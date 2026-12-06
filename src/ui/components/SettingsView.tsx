import {
  AlertTriangle,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  ArrowUpDown,
  BookOpen,
  CheckCircle2,
  Copy,
  Cpu,
  Database,
  Download,
  Eye,
  EyeOff,
  FileCode2,
  Filter,
  FlaskConical,
  GitMerge,
  Info,
  Loader2,
  Plus,
  RefreshCw,
  Save,
  Scissors,
  Search,
  Sparkles,
  Terminal,
  Trash2,
  Upload,
  Wifi,
  Zap,
} from 'lucide-preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import {
  THINKING_EFFORT_OPTIONS,
  createDefaultEmbeddingPreset,
  createDefaultLlmPreset,
  createDefaultRerankPreset,
  type ApiProtocol,
  type DevLogEntry,
  type DuplicateEntitySuggestion,
  type EmbeddingApiPreset,
  type FloorChronicleItem,
  type LlmApiPreset,
  type MemoGraphController,
  type MemoGraphSettings,
  type PresetTestResult,
  type ProjectedGraph,
  type RerankApiPreset,
  type TagAction,
  type TagCleanRule,
  type ThinkingEffort,
  type TriggerMode,
  type TruncationMode,
} from '../../types';
import {
  MEMORY_MODE_DESCRIPTORS,
  applyMemoryMode,
  detectMemoryMode,
  getMemoryModeLabel,
  type SelectableMemoryRecallMode,
} from '../../core/memoryMode';
import { DevLogsPanel } from './DevLogsPanel';
import { ENTITY_KIND_LABELS, TAG_ACTION_LABELS, THINKING_EFFORT_LABELS } from './labels';

export type AtelierSection = 'llm' | 'embedding' | 'tags' | 'truncation' | 'devlogs';

interface SettingsViewProps {
  settings: MemoGraphSettings;
  characterKey: string | null;
  characterName: string;
  chronicle: FloorChronicleItem[];
  projectedGraph: ProjectedGraph | null;
  devLogs: DevLogEntry[];
  activeSection?: AtelierSection;
  onSectionChange?: (section: AtelierSection) => void;
  controller: MemoGraphController;
}

function createId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function computeProjectedSwipeKey(graph: ProjectedGraph | null): string {
  if (!graph) return '';
  const swipes = graph.activeFloorSwipes
    .map((item) => `${item.floorId}:${item.swipeId}`)
    .join(',');
  return `${graph.chatId}|${swipes}`;
}

function computeProjectedGraphSignature(graph: ProjectedGraph | null): string {
  if (!graph) return '';
  const mergedKeys = Object.keys(graph.manualOverrides.mergedEntities).sort().join(',');
  const entitiesSig = [...graph.entities.values()]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((e) => `${e.id}:${e.kind}:${e.name}:${e.aliases.join('\u001f')}:${e.summary}`)
    .join('\u001e');
  return `${computeProjectedSwipeKey(graph)}|${graph.entities.size}|${entitiesSig}|${mergedKeys}`;
}

export function SettingsView({
  settings,
  characterKey,
  characterName,
  chronicle,
  projectedGraph,
  devLogs,
  activeSection,
  onSectionChange,
  controller,
}: SettingsViewProps) {
  const [localSection, setLocalSection] = useState<AtelierSection>(activeSection ?? 'llm');
  const section = activeSection ?? localSection;
  const setSection = (next: AtelierSection) => {
    setLocalSection(next);
    onSectionChange?.(next);
  };

  const devLogAlertCount = useMemo(() => {
    let errors = 0;
    let warns = 0;
    for (const entry of devLogs) {
      if (entry.level === 'error') errors += 1;
      else if (entry.level === 'warn') warns += 1;
    }
    return { errors, warns };
  }, [devLogs]);

  // ================= 1. LLM Presets State =================
  const [selectedLlmId, setSelectedLlmId] = useState<string | null>(
    settings.activeExtractPresetId ?? settings.llmPresets[0]?.id ?? null,
  );
  const [llmDraft, setLlmDraft] = useState<LlmApiPreset | null>(null);
  const [showLlmKey, setShowLlmKey] = useState(false);
  const [llmModels, setLlmModels] = useState<string[]>([]);
  const [fetchingLlmModels, setFetchingLlmModels] = useState(false);
  const [testingLlm, setTestingLlm] = useState(false);
  const [llmTestResult, setLlmTestResult] = useState<PresetTestResult | null>(null);
  const [llmModelFilter, setLlmModelFilter] = useState('');

  // ================= 2. Retrieval & Recall Enhancement State =================
  const [retrievalTab, setRetrievalTab] = useState<'embedding' | 'rerank' | 'rewrite' | 'decision'>(
    'embedding',
  );
  const [decisionMaxCandidatesInput, setDecisionMaxCandidatesInput] = useState(() =>
    String(settings.retrieval.decisionMaxCandidates),
  );
  const [selectedEmbId, setSelectedEmbId] = useState<string | null>(
    settings.activeEmbeddingPresetId ?? settings.embeddingPresets[0]?.id ?? null,
  );
  const [embDraft, setEmbDraft] = useState<EmbeddingApiPreset | null>(null);
  const [showEmbKey, setShowEmbKey] = useState(false);
  const [embModels, setEmbModels] = useState<string[]>([]);
  const [fetchingEmbModels, setFetchingEmbModels] = useState(false);
  const [testingEmb, setTestingEmb] = useState(false);
  const [embTestResult, setEmbTestResult] = useState<PresetTestResult | null>(null);

  // ================= 2b. Rerank Presets State =================
  const [selectedRerankId, setSelectedRerankId] = useState<string | null>(
    settings.activeRerankPresetId ?? settings.rerankPresets[0]?.id ?? null,
  );
  const [rerankDraft, setRerankDraft] = useState<RerankApiPreset | null>(null);
  const [showRerankKey, setShowRerankKey] = useState(false);
  const [rerankModels, setRerankModels] = useState<string[]>([]);
  const [fetchingRerankModels, setFetchingRerankModels] = useState(false);
  const [testingRerank, setTestingRerank] = useState(false);
  const [rerankTestResult, setRerankTestResult] = useState<PresetTestResult | null>(null);

  // ================= 3. Tag Cleaning & Sandbox State =================
  const [ruleScope, setRuleScope] = useState<'global' | 'character'>('global');
  const [addRuleTab, setAddRuleTab] = useState<'tag_name' | 'custom_regex'>('tag_name');
  const [newRuleName, setNewRuleName] = useState('');
  const [newTagName, setNewTagName] = useState('');
  const [newRuleAction, setNewRuleAction] = useState<TagAction>('drop_block');
  const [newChannelName, setNewChannelName] = useState('');
  const [newRegexPattern, setNewRegexPattern] = useState('');
  const [newRegexFlags, setNewRegexFlags] = useState('gis');
  const [newRegexReplace, setNewRegexReplace] = useState('');
  const [sandboxRaw, setSandboxRaw] = useState(
    `<think>\n主角此刻心里暗自盘算着隐瞒怀表的事情。\n</think>\n<content>\n沈辞轻轻合上怀表盖，不动声色地放回大衣内袋：“昨晚我一直在书房整理旧信，没见过那把钥匙。”\n</content>\n<UpdateVariable>\n{"沈辞.信任度": 42, "怀表.位置": "大衣内袋"}\n</UpdateVariable>\n<ooc>（这里安排一个伏笔）</ooc>`,
  );
  const [sandboxTab, setSandboxTab] = useState<'prose' | 'removed'>('prose');

  // ================= 4. Truncation / Backup / Compaction State =================
  const [syncingRegex, setSyncingRegex] = useState(false);
  const [exportIncludeEmbeddings, setExportIncludeEmbeddings] = useState(false);
  const importInputRef = useRef<HTMLInputElement>(null);
  const [exportingHandover, setExportingHandover] = useState<'markdown' | 'world_info' | null>(
    null,
  );
  const [handoverFeedback, setHandoverFeedback] = useState<{
    level: 'success' | 'error';
    text: string;
  } | null>(null);
  const [dedupeSuggestions, setDedupeSuggestions] = useState<DuplicateEntitySuggestion[]>([]);
  const [dedupeScanned, setDedupeScanned] = useState(false);
  const [scanningDedupe, setScanningDedupe] = useState(false);
  const [mergingPairKey, setMergingPairKey] = useState<string | null>(null);
  const [dedupeFeedback, setDedupeFeedback] = useState<{
    level: 'success' | 'info' | 'error';
    text: string;
  } | null>(null);
  const projectedGraphSignature = useMemo(
    () => computeProjectedGraphSignature(projectedGraph),
    [projectedGraph],
  );
  const latestProjectedGraphRef = useRef<ProjectedGraph | null>(projectedGraph);
  const latestProjectedGraphSignatureRef = useRef<string>(projectedGraphSignature);
  latestProjectedGraphRef.current = projectedGraph;
  latestProjectedGraphSignatureRef.current = projectedGraphSignature;
  const dedupeScannedSignatureRef = useRef<string | null>(null);
  const mergingDedupeInFlightRef = useRef(false);
  const pendingMergeTransitionRef = useRef<{
    preMergeSignature: string;
    expectedSwipeKey: string;
    mergedSourceId: string;
  } | null>(null);
  const [autoChapterIntervalInput, setAutoChapterIntervalInput] = useState(() =>
    String(settings.compaction.autoChapterInterval),
  );
  const [spanVectorKeepInput, setSpanVectorKeepInput] = useState(() =>
    String(settings.compaction.spanVectorKeepRecentFloors),
  );
  const [pruningSpanVectors, setPruningSpanVectors] = useState(false);
  const [pruneFeedback, setPruneFeedback] = useState<{
    level: 'success' | 'info' | 'error';
    text: string;
  } | null>(null);

  useEffect(() => {
    setAutoChapterIntervalInput(String(settings.compaction.autoChapterInterval));
  }, [settings.compaction.autoChapterInterval]);

  useEffect(() => {
    setSpanVectorKeepInput(String(settings.compaction.spanVectorKeepRecentFloors));
  }, [settings.compaction.spanVectorKeepRecentFloors]);

  useEffect(() => {
    setDecisionMaxCandidatesInput(String(settings.retrieval.decisionMaxCandidates));
  }, [settings.retrieval.decisionMaxCandidates]);

  useEffect(() => {
    setHandoverFeedback(null);
  }, [projectedGraph?.chatId]);

  useEffect(() => {
    if (mergingDedupeInFlightRef.current) return;
    if (pendingMergeTransitionRef.current) {
      const pending = pendingMergeTransitionRef.current;
      pendingMergeTransitionRef.current = null;
      if (
        projectedGraph &&
        projectedGraphSignature !== pending.preMergeSignature &&
        computeProjectedSwipeKey(projectedGraph) === pending.expectedSwipeKey &&
        !projectedGraph.entities.has(pending.mergedSourceId)
      ) {
        dedupeScannedSignatureRef.current = projectedGraphSignature;
        return;
      }
    }
    if (dedupeScannedSignatureRef.current === projectedGraphSignature) return;
    dedupeScannedSignatureRef.current = null;
    setDedupeSuggestions([]);
    setDedupeScanned(false);
    setDedupeFeedback(null);
    setMergingPairKey(null);
  }, [projectedGraphSignature]);

  const stProfiles = useMemo(() => controller.listStConnectionProfiles(), [controller, section]);
  const twintailDetected = Boolean(
    (globalThis as Record<string, unknown>).__twintailPlugin__,
  );

  const resolvedLlmPreset =
    settings.llmPresets.find((p) => p.id === selectedLlmId) ??
    settings.llmPresets[0] ??
    null;
  const resolvedLlmId = resolvedLlmPreset?.id ?? null;
  const resolvedLlmSnapshot = resolvedLlmPreset ? JSON.stringify(resolvedLlmPreset) : '';
  const prevLlmIdRef = useRef<string | null>(resolvedLlmId);

  // Keep selected LLM draft synced only when selection or saved preset content changes
  useEffect(() => {
    if (selectedLlmId !== resolvedLlmId) {
      setSelectedLlmId(resolvedLlmId);
    }
    setLlmDraft(resolvedLlmSnapshot ? (JSON.parse(resolvedLlmSnapshot) as LlmApiPreset) : null);
    if (prevLlmIdRef.current !== resolvedLlmId) {
      prevLlmIdRef.current = resolvedLlmId;
      setLlmTestResult(null);
      setLlmModels([]);
    }
  }, [resolvedLlmId, resolvedLlmSnapshot]);

  const resolvedEmbPreset =
    settings.embeddingPresets.find((p) => p.id === selectedEmbId) ??
    settings.embeddingPresets[0] ??
    null;
  const resolvedEmbId = resolvedEmbPreset?.id ?? null;
  const resolvedEmbSnapshot = resolvedEmbPreset ? JSON.stringify(resolvedEmbPreset) : '';
  const prevEmbIdRef = useRef<string | null>(resolvedEmbId);

  // Keep selected Embedding draft synced only when selection or saved preset content changes
  useEffect(() => {
    if (selectedEmbId !== resolvedEmbId) {
      setSelectedEmbId(resolvedEmbId);
    }
    setEmbDraft(
      resolvedEmbSnapshot ? (JSON.parse(resolvedEmbSnapshot) as EmbeddingApiPreset) : null,
    );
    if (prevEmbIdRef.current !== resolvedEmbId) {
      prevEmbIdRef.current = resolvedEmbId;
      setEmbTestResult(null);
      setEmbModels([]);
    }
  }, [resolvedEmbId, resolvedEmbSnapshot]);

  const resolvedRerankPreset =
    settings.rerankPresets.find((p) => p.id === selectedRerankId) ??
    settings.rerankPresets[0] ??
    null;
  const resolvedRerankId = resolvedRerankPreset?.id ?? null;
  const resolvedRerankSnapshot = resolvedRerankPreset
    ? JSON.stringify(resolvedRerankPreset)
    : '';
  const prevRerankIdRef = useRef<string | null>(resolvedRerankId);

  // Keep selected Rerank draft synced only when selection or saved preset content changes
  useEffect(() => {
    if (selectedRerankId !== resolvedRerankId) {
      setSelectedRerankId(resolvedRerankId);
    }
    setRerankDraft(
      resolvedRerankSnapshot ? (JSON.parse(resolvedRerankSnapshot) as RerankApiPreset) : null,
    );
    if (prevRerankIdRef.current !== resolvedRerankId) {
      prevRerankIdRef.current = resolvedRerankId;
      setRerankTestResult(null);
      setRerankModels([]);
    }
  }, [resolvedRerankId, resolvedRerankSnapshot]);

  // Active tag rules based on selected scope
  const hasCharOverride = Boolean(
    characterKey && settings.characterRuleOverrides[characterKey],
  );
  const scopedRules: TagCleanRule[] = useMemo(() => {
    const list =
      ruleScope === 'character' && characterKey && settings.characterRuleOverrides[characterKey]
        ? settings.characterRuleOverrides[characterKey]
        : settings.tagRules;
    return [...list].sort((a, b) => a.order - b.order);
  }, [ruleScope, characterKey, settings.tagRules, settings.characterRuleOverrides]);

  const sandboxResult = useMemo(() => {
    return controller.previewTagCleaning(sandboxRaw, scopedRules);
  }, [controller, sandboxRaw, scopedRules]);

  const updateScopedRules = async (nextRules: TagCleanRule[]) => {
    const normalized = nextRules.map((r, idx) => ({ ...r, order: (idx + 1) * 10 }));
    await controller.updateSettings((prev) => {
      if (ruleScope === 'character' && characterKey) {
        return {
          ...prev,
          characterRuleOverrides: {
            ...prev.characterRuleOverrides,
            [characterKey]: normalized,
          },
        };
      }
      return { ...prev, tagRules: normalized };
    });
  };

  // ================= LLM Preset Handlers =================
  const handleAddLlmPreset = async () => {
    const next = createDefaultLlmPreset(createId('llm'));
    next.name = `副模型渠道 ${settings.llmPresets.length + 1}`;
    await controller.saveLlmPreset(next);
    if (!settings.activeExtractPresetId) {
      await controller.updateSettings((prev) => ({
        ...prev,
        activeExtractPresetId: next.id,
      }));
    }
    setSelectedLlmId(next.id);
  };

  const handleDuplicateLlmPreset = async (preset: LlmApiPreset) => {
    const copy: LlmApiPreset = {
      ...preset,
      id: createId('llm'),
      name: `${preset.name} (副本)`,
    };
    await controller.saveLlmPreset(copy);
    setSelectedLlmId(copy.id);
  };

  const handleSaveLlmDraft = async () => {
    if (!llmDraft) return;
    await controller.saveLlmPreset(llmDraft);
  };

  const handleFetchLlmModels = async () => {
    if (!llmDraft) return;
    setFetchingLlmModels(true);
    try {
      const models = await controller.fetchModelsForLlmPreset(llmDraft);
      setLlmModels(models);
      setLlmModelFilter('');
    } finally {
      setFetchingLlmModels(false);
    }
  };

  const handleTestLlm = async () => {
    if (!llmDraft) return;
    setTestingLlm(true);
    setLlmTestResult(null);
    try {
      const res = await controller.testLlmPreset(llmDraft);
      setLlmTestResult(res);
    } finally {
      setTestingLlm(false);
    }
  };

  // ================= Embedding Preset Handlers =================
  const handleAddEmbPreset = async () => {
    const next = createDefaultEmbeddingPreset(createId('emb'));
    next.name = `Embedding 渠道 ${settings.embeddingPresets.length + 1}`;
    await controller.saveEmbeddingPreset(next);
    if (!settings.activeEmbeddingPresetId) {
      await controller.updateSettings((prev) => ({
        ...prev,
        activeEmbeddingPresetId: next.id,
      }));
    }
    setSelectedEmbId(next.id);
  };

  const handleSaveEmbDraft = async () => {
    if (!embDraft) return;
    await controller.saveEmbeddingPreset(embDraft);
  };

  const handleFetchEmbModels = async () => {
    if (!embDraft) return;
    setFetchingEmbModels(true);
    try {
      const models = await controller.fetchModelsForEmbeddingPreset(embDraft);
      setEmbModels(models);
    } finally {
      setFetchingEmbModels(false);
    }
  };

  const handleTestEmb = async () => {
    if (!embDraft) return;
    setTestingEmb(true);
    setEmbTestResult(null);
    try {
      const res = await controller.testEmbeddingPreset(embDraft);
      setEmbTestResult(res);
    } finally {
      setTestingEmb(false);
    }
  };

  // ================= Rerank Preset Handlers =================
  const handleAddRerankPreset = async () => {
    const next = createDefaultRerankPreset(createId('rerank'));
    next.name = `Rerank 渠道 ${settings.rerankPresets.length + 1}`;
    await controller.saveRerankPreset(next);
    setSelectedRerankId(next.id);
  };

  const handleSaveRerankDraft = async () => {
    if (!rerankDraft) return;
    const normalized: RerankApiPreset = {
      ...rerankDraft,
      topN: Math.max(1, Math.round(Number.isFinite(rerankDraft.topN) ? rerankDraft.topN : 20)),
      scoreThreshold: Math.min(
        1,
        Math.max(
          0,
          Number.isFinite(rerankDraft.scoreThreshold) ? rerankDraft.scoreThreshold : 0.15,
        ),
      ),
      timeoutSec: Math.max(
        5,
        Math.round(Number.isFinite(rerankDraft.timeoutSec) ? rerankDraft.timeoutSec : 30),
      ),
    };
    await controller.saveRerankPreset(normalized);
  };

  const handleFetchRerankModels = async () => {
    if (!rerankDraft) return;
    setFetchingRerankModels(true);
    try {
      const models = await controller.fetchModelsForRerankPreset(rerankDraft);
      setRerankModels(models);
    } finally {
      setFetchingRerankModels(false);
    }
  };

  const handleTestRerank = async () => {
    if (!rerankDraft) return;
    setTestingRerank(true);
    setRerankTestResult(null);
    try {
      const res = await controller.testRerankPreset(rerankDraft);
      setRerankTestResult(res);
    } finally {
      setTestingRerank(false);
    }
  };

  // ================= Tag Rule Handlers =================
  const handleAddCustomRule = async () => {
    if (addRuleTab === 'tag_name') {
      const cleanTag = newTagName.trim().replace(/^<|>$/g, '').replace(/^\//, '');
      if (!cleanTag) return;
      const rule: TagCleanRule = {
        id: createId('rule'),
        name:
          newRuleName.trim() ||
          `${TAG_ACTION_LABELS[newRuleAction]} <${cleanTag}>`,
        enabled: true,
        builtIn: false,
        mode: 'tag_name',
        tagName: cleanTag,
        action: newRuleAction,
        channelName:
          newRuleAction === 'extract_channel'
            ? newChannelName.trim() || cleanTag.toLowerCase()
            : undefined,
        order: (scopedRules.length + 1) * 10,
      };
      await updateScopedRules([...scopedRules, rule]);
      setNewRuleName('');
      setNewTagName('');
      setNewChannelName('');
    } else {
      if (!newRegexPattern.trim()) return;
      const rule: TagCleanRule = {
        id: createId('rule'),
        name: newRuleName.trim() || `自定义正则 /${newRegexPattern.slice(0, 18)}/`,
        enabled: true,
        builtIn: false,
        mode: 'custom_regex',
        pattern: newRegexPattern,
        flags: newRegexFlags.trim() || 'gis',
        action: newRuleAction,
        channelName:
          newRuleAction === 'extract_channel'
            ? newChannelName.trim() || 'custom'
            : undefined,
        replaceWith: newRegexReplace.length > 0 ? newRegexReplace : undefined,
        order: (scopedRules.length + 1) * 10,
      };
      await updateScopedRules([...scopedRules, rule]);
      setNewRuleName('');
      setNewRegexPattern('');
      setNewRegexReplace('');
      setNewChannelName('');
    }
  };

  const handleMoveRule = async (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= scopedRules.length) return;
    const copy = [...scopedRules];
    const [moved] = copy.splice(index, 1);
    copy.splice(target, 0, moved);
    await updateScopedRules(copy);
  };

  // ================= Export / Import Handlers =================
  const handleExportJson = async () => {
    const json = await controller.exportChatMemoryJson({
      includeEmbeddings: exportIncludeEmbeddings,
    });
    const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `memograph-backup-${exportIncludeEmbeddings ? 'full' : 'lite'}-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleImportFile = async (e: Event) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    const text = await file.text();
    await controller.importChatMemoryJson(text);
    input.value = '';
  };

  const handleExportSeasonHandover = async (format: 'markdown' | 'world_info') => {
    setExportingHandover(format);
    setHandoverFeedback(null);
    try {
      const content = await controller.exportSeasonHandover(format);
      const dateStr = new Date().toISOString().slice(0, 10);
      const isMd = format === 'markdown';
      const filename = isMd
        ? `memograph-season-handover-${dateStr}.md`
        : `memograph-world-info-${dateStr}.json`;
      const mimeType = isMd
        ? 'text/markdown;charset=utf-8'
        : 'application/json;charset=utf-8';
      const blob = new Blob([content], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      URL.revokeObjectURL(url);
      setHandoverFeedback({
        level: 'success',
        text: `已导出 ${filename}`,
      });
    } catch (err) {
      setHandoverFeedback({
        level: 'error',
        text: `导出失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setExportingHandover(null);
    }
  };

  const handleScanDuplicates = async () => {
    const scanGraph = latestProjectedGraphRef.current;
    const scanSignature = latestProjectedGraphSignatureRef.current;
    if (!scanGraph || !scanSignature) return;
    pendingMergeTransitionRef.current = null;
    setScanningDedupe(true);
    setDedupeFeedback(null);
    try {
      const list = await controller.getDuplicateEntitySuggestions();
      if (latestProjectedGraphSignatureRef.current !== scanSignature) {
        dedupeScannedSignatureRef.current = null;
        setDedupeSuggestions([]);
        setDedupeScanned(false);
        setDedupeFeedback({
          level: 'info',
          text: '图谱投影在扫描期间已变化，请重新扫描疑似重复实体',
        });
        return;
      }
      dedupeScannedSignatureRef.current = scanSignature;
      setDedupeSuggestions(list);
      setDedupeScanned(true);
    } catch (err) {
      setDedupeFeedback({
        level: 'error',
        text: `扫描失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setScanningDedupe(false);
    }
  };

  const handleMergeSuggestion = async (suggestion: DuplicateEntitySuggestion) => {
    const currentGraph = latestProjectedGraphRef.current;
    const preMergeSignature = latestProjectedGraphSignatureRef.current;
    const sourceEntity = currentGraph?.entities.get(suggestion.sourceId);
    const targetEntity = currentGraph?.entities.get(suggestion.targetId);
    if (
      !currentGraph ||
      !dedupeScannedSignatureRef.current ||
      dedupeScannedSignatureRef.current !== preMergeSignature ||
      !sourceEntity ||
      !targetEntity ||
      sourceEntity.kind !== suggestion.kind ||
      targetEntity.kind !== suggestion.kind
    ) {
      pendingMergeTransitionRef.current = null;
      dedupeScannedSignatureRef.current = null;
      setDedupeSuggestions([]);
      setDedupeScanned(false);
      setDedupeFeedback({
        level: 'info',
        text: '图谱投影已变化，旧去重建议已失效，请重新扫描后再合并',
      });
      return;
    }

    const preMergeSwipeKey = computeProjectedSwipeKey(currentGraph);
    const pairKey = `${suggestion.sourceId}::${suggestion.targetId}`;
    pendingMergeTransitionRef.current = null;
    mergingDedupeInFlightRef.current = true;
    setMergingPairKey(pairKey);
    setDedupeFeedback(null);
    const sourceName =
      currentGraph.entities.get(suggestion.sourceId)?.name ?? suggestion.sourceId;
    const targetName =
      currentGraph.entities.get(suggestion.targetId)?.name ?? suggestion.targetId;
    try {
      await controller.applyManualOverride({
        type: 'merge_entities',
        sourceEntityId: suggestion.sourceId,
        targetEntityId: suggestion.targetId,
      });
      const rescanStartSignature = latestProjectedGraphSignatureRef.current;
      try {
        const refreshed = await controller.getDuplicateEntitySuggestions();
        const postRescanGraph = latestProjectedGraphRef.current;
        const postRescanSignature = latestProjectedGraphSignatureRef.current;
        const swipeChanged = computeProjectedSwipeKey(postRescanGraph) !== preMergeSwipeKey;
        const changedDuringRescan =
          rescanStartSignature !== preMergeSignature &&
          postRescanSignature !== rescanStartSignature;
        if (!postRescanGraph || swipeChanged || changedDuringRescan) {
          dedupeScannedSignatureRef.current = null;
          setDedupeSuggestions([]);
          setDedupeScanned(false);
          setDedupeFeedback({
            level: 'info',
            text: `已将「${sourceName}」合并入「${targetName}」，图谱投影已变化，请重新扫描`,
          });
          return;
        }
        if (postRescanSignature !== preMergeSignature) {
          dedupeScannedSignatureRef.current = postRescanSignature;
        } else {
          pendingMergeTransitionRef.current = {
            preMergeSignature,
            expectedSwipeKey: preMergeSwipeKey,
            mergedSourceId: suggestion.sourceId,
          };
          dedupeScannedSignatureRef.current = preMergeSignature;
        }
        setDedupeSuggestions(refreshed);
        setDedupeScanned(true);
        setDedupeFeedback({
          level: 'success',
          text:
            refreshed.length === 0
              ? `已将「${sourceName}」合并入「${targetName}」，未发现其余疑似重复实体`
              : `已将「${sourceName}」合并入「${targetName}」，剩余 ${refreshed.length} 组疑似重复`,
        });
      } catch (rescanErr) {
        dedupeScannedSignatureRef.current = null;
        setDedupeSuggestions([]);
        setDedupeScanned(false);
        setDedupeFeedback({
          level: 'error',
          text: `已合并，但自动重扫失败：${rescanErr instanceof Error ? rescanErr.message : String(rescanErr)}`,
        });
      }
    } catch (err) {
      if (latestProjectedGraphSignatureRef.current !== preMergeSignature) {
        dedupeScannedSignatureRef.current = null;
        setDedupeSuggestions([]);
        setDedupeScanned(false);
      }
      setDedupeFeedback({
        level: 'error',
        text: `合并失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      mergingDedupeInFlightRef.current = false;
      setMergingPairKey(null);
    }
  };

  const handlePruneSpanVectors = async () => {
    setPruningSpanVectors(true);
    setPruneFeedback(null);
    try {
      const { deletedCount } = await controller.pruneOldSpanVectors();
      if (deletedCount > 0) {
        setPruneFeedback({
          level: 'success',
          text: `已释放 ${deletedCount} 条旧切片向量`,
        });
      } else {
        setPruneFeedback({
          level: 'info',
          text: '当前无需释放',
        });
      }
    } catch (err) {
      setPruneFeedback({
        level: 'error',
        text: `释放失败：${err instanceof Error ? err.message : String(err)}`,
      });
    } finally {
      setPruningSpanVectors(false);
    }
  };

  const filteredLlmModels = useMemo(() => {
    const q = llmModelFilter.trim().toLowerCase();
    if (!q) return llmModels;
    return llmModels.filter((m) => m.toLowerCase().includes(q));
  }, [llmModels, llmModelFilter]);

  const activeExtractPreset = useMemo(
    () => settings.llmPresets.find((p) => p.id === settings.activeExtractPresetId) ?? null,
    [settings.llmPresets, settings.activeExtractPresetId],
  );
  const hasActiveEmbedding = useMemo(
    () =>
      Boolean(
        settings.activeEmbeddingPresetId &&
          settings.embeddingPresets.some((p) => p.id === settings.activeEmbeddingPresetId),
      ),
    [settings.activeEmbeddingPresetId, settings.embeddingPresets],
  );
  const hasActiveRerankPreset = useMemo(
    () =>
      Boolean(
        settings.activeRerankPresetId &&
          settings.rerankPresets.some((p) => p.id === settings.activeRerankPresetId),
      ),
    [settings.activeRerankPresetId, settings.rerankPresets],
  );
  const effectiveRewritePreset = useMemo(() => {
    const targetId = settings.retrieval.queryRewritePresetId ?? settings.activeExtractPresetId;
    if (!targetId) return null;
    return settings.llmPresets.find((p) => p.id === targetId) ?? null;
  }, [
    settings.retrieval.queryRewritePresetId,
    settings.activeExtractPresetId,
    settings.llmPresets,
  ]);
  const effectiveDecisionPreset = useMemo(() => {
    const targetId = settings.retrieval.decisionPresetId ?? settings.activeExtractPresetId;
    if (!targetId) return null;
    return settings.llmPresets.find((p) => p.id === targetId) ?? null;
  }, [
    settings.retrieval.decisionPresetId,
    settings.activeExtractPresetId,
    settings.llmPresets,
  ]);
  const hasHeavyDecisionThinking = Boolean(
    effectiveDecisionPreset &&
      (effectiveDecisionPreset.thinkingEffort === 'medium' ||
        effectiveDecisionPreset.thinkingEffort === 'high' ||
        effectiveDecisionPreset.thinkingEffort === 'xhigh' ||
        effectiveDecisionPreset.thinkingEffort === 'max'),
  );

  const currentMemoryMode = useMemo(() => detectMemoryMode(settings), [settings]);
  const [memoryModeNotice, setMemoryModeNotice] = useState<{
    text: string;
    focusTab?: 'embedding' | 'rerank' | 'rewrite' | 'decision' | 'llm';
  } | null>(null);
  const suppressModeNoticeClearRef = useRef(false);

  useEffect(() => {
    if (suppressModeNoticeClearRef.current) {
      suppressModeNoticeClearRef.current = false;
      return;
    }
    setMemoryModeNotice(null);
  }, [currentMemoryMode]);

  useEffect(() => {
    if (!memoryModeNotice?.focusTab) return;
    if (memoryModeNotice.focusTab === 'rerank') {
      if (hasActiveRerankPreset) setMemoryModeNotice(null);
      return;
    }
    if (currentMemoryMode === 'custom') return;
    const latest = applyMemoryMode(settings, currentMemoryMode);
    if (!latest.notice) {
      setMemoryModeNotice(null);
    } else if (
      latest.notice !== memoryModeNotice.text ||
      latest.focusTab !== memoryModeNotice.focusTab
    ) {
      setMemoryModeNotice({ text: latest.notice, focusTab: latest.focusTab });
    }
  }, [
    memoryModeNotice,
    currentMemoryMode,
    hasActiveRerankPreset,
    effectiveDecisionPreset,
    effectiveRewritePreset,
    settings,
  ]);

  const handleSelectMemoryMode = (mode: SelectableMemoryRecallMode) => {
    const result = applyMemoryMode(settings, mode);
    const nextMode = detectMemoryMode(result.settings);
    const changed =
      result.settings.retrieval.queryRewriteEnabled !== settings.retrieval.queryRewriteEnabled ||
      result.settings.retrieval.decisionEnabled !== settings.retrieval.decisionEnabled ||
      result.settings.activeRerankPresetId !== settings.activeRerankPresetId;
    if (changed) {
      void controller.updateSettings((prev) => applyMemoryMode(prev, mode).settings);
    }
    if (result.notice) {
      if (nextMode !== currentMemoryMode) {
        suppressModeNoticeClearRef.current = true;
      }
      setMemoryModeNotice({ text: result.notice, focusTab: result.focusTab });
      if (
        result.focusTab === 'rerank' ||
        result.focusTab === 'decision' ||
        result.focusTab === 'rewrite'
      ) {
        setRetrievalTab(result.focusTab);
      }
    } else {
      suppressModeNoticeClearRef.current = false;
      setMemoryModeNotice(null);
    }
  };

  return (
    <div class="mg-atelier">
      {/* Sub-Navigation Sidebar (Sticky horizontal strip on mobile <= 768px) */}
      <nav class="mg-atelier-sidebar" aria-label="配置分组导航">
        <div
          class="mg-serif mg-atelier-sidebar-title"
          style={{
            fontSize: '12px',
            color: 'var(--mg-ink-muted)',
            padding: '0 10px 8px',
            letterSpacing: '0.06em',
          }}
        >
          ATELIER · 工作间配置
        </div>

        <button
          type="button"
          class={`mg-atelier-nav-btn ${section === 'llm' ? 'mg-atelier-nav-btn--active' : ''}`}
          onClick={() => setSection('llm')}
        >
          <Cpu size={15} />
          <span>副 API 预设库</span>
        </button>

        <button
          type="button"
          class={`mg-atelier-nav-btn ${section === 'embedding' ? 'mg-atelier-nav-btn--active' : ''}`}
          onClick={() => setSection('embedding')}
        >
          <Database size={15} />
          <span>检索与召回增强</span>
        </button>

        <button
          type="button"
          class={`mg-atelier-nav-btn ${section === 'tags' ? 'mg-atelier-nav-btn--active' : ''}`}
          onClick={() => setSection('tags')}
        >
          <Filter size={15} />
          <span>标签清洗与沙盒</span>
        </button>

        <button
          type="button"
          class={`mg-atelier-nav-btn ${section === 'truncation' ? 'mg-atelier-nav-btn--active' : ''}`}
          onClick={() => setSection('truncation')}
        >
          <Scissors size={15} />
          <span>截断、预算与快捷入口</span>
        </button>

        <button
          type="button"
          class={`mg-atelier-nav-btn ${section === 'devlogs' ? 'mg-atelier-nav-btn--active' : ''}`}
          onClick={() => setSection('devlogs')}
        >
          <Terminal size={15} />
          <span>开发者日志</span>
          {(devLogAlertCount.errors > 0 || devLogAlertCount.warns > 0) && (
            <span
              class={`mg-atelier-nav-count mg-mono ${
                devLogAlertCount.errors > 0
                  ? 'mg-atelier-nav-count--error'
                  : 'mg-atelier-nav-count--warn'
              }`}
              title={`${devLogAlertCount.errors} 条错误 · ${devLogAlertCount.warns} 条警告`}
            >
              {devLogAlertCount.errors > 0
                ? devLogAlertCount.errors
                : devLogAlertCount.warns}
            </span>
          )}
        </button>

        <div class="mg-atelier-master-switch" style={{ marginTop: 'auto', padding: '12px 10px 4px' }}>
          <div class="mg-row-between">
            <span class="mg-hint">插件总开关</span>
            <button
              type="button"
              role="switch"
              aria-checked={settings.enabled}
              class={`mg-switch ${settings.enabled ? 'mg-switch--on' : ''}`}
              onClick={() =>
                controller.updateSettings((prev) => ({ ...prev, enabled: !prev.enabled }))
              }
            >
              <span class="mg-switch-thumb" />
            </button>
          </div>
        </div>
      </nav>

      {/* Main Content Area */}
      <div class="mg-atelier-content">
        {/* ============================================================
            SECTION 1: 副 API 预设库 (完整 10 项参数 + 协议选择)
           ============================================================ */}
        {section === 'llm' && (
          <>
            <div class="mg-row-between" style={{ flexWrap: 'wrap' }}>
              <div>
                <h2 class="mg-section-heading">独立副 API 预设库</h2>
                <p class="mg-hint" style={{ margin: 0 }}>
                  用于异步抽取记忆图谱，完全独立于 SillyTavern 正文对话模型。
                </p>
              </div>
              <button
                type="button"
                class="mg-btn mg-btn--accent"
                onClick={handleAddLlmPreset}
              >
                <Plus size={14} />
                新增副模型预设
              </button>
            </div>

            <div class="mg-preset-layout">
              {/* Preset Cards List */}
              <div class="mg-col mg-preset-list">
                {settings.llmPresets.length === 0 ? (
                  <div class="mg-card" style={{ padding: '20px 16px', textAlign: 'center' }}>
                    <div class="mg-serif" style={{ fontWeight: 700, marginBottom: '6px' }}>
                      尚未添加副模型渠道
                    </div>
                    <p class="mg-hint" style={{ margin: '0 0 12px' }}>
                      建议配置响应快、性价比高的独立模型（如 DeepSeek / Gemini Flash / GPT-4o-mini）。
                    </p>
                    <button
                      type="button"
                      class="mg-btn mg-btn--sm mg-btn--accent"
                      onClick={handleAddLlmPreset}
                    >
                      <Plus size={13} />
                      创建首个预设
                    </button>
                  </div>
                ) : (
                  <>
                    {settings.llmPresets.map((preset) => {
                      const isExtract = settings.activeExtractPresetId === preset.id;
                      const isSelected = selectedLlmId === preset.id;
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          class={`mg-preset-card ${isSelected ? 'mg-preset-card--selected' : ''}`}
                          onClick={() => setSelectedLlmId(preset.id)}
                        >
                          <div class="mg-row-between">
                            <strong style={{ fontSize: '13.5px' }}>{preset.name}</strong>
                            <span class="mg-badge mg-mono">{preset.protocol}</span>
                          </div>
                          <div
                            class="mg-mono mg-hint"
                            style={{
                              fontSize: '11.5px',
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {preset.model || '未选择模型'}
                          </div>
                          {isExtract && (
                            <div class="mg-row" style={{ gap: '5px', flexWrap: 'wrap', marginTop: '2px' }}>
                              <span class="mg-badge mg-badge--entity">当前抽取模型</span>
                            </div>
                          )}
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      class="mg-preset-add-card"
                      onClick={handleAddLlmPreset}
                    >
                      <Plus size={16} />
                      <span>新增预设</span>
                    </button>
                  </>
                )}
              </div>

              {/* Preset Detail Editor (All 10 Parameters + Protocol) */}
              {llmDraft ? (
                <div class="mg-card mg-preset-editor" style={{ padding: '18px 20px' }}>
                  <div class="mg-row-between mg-preset-top-actions" style={{ marginBottom: '14px', flexWrap: 'wrap' }}>
                    <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        class={`mg-btn mg-btn--xs mg-preset-activate-btn ${
                          settings.activeExtractPresetId === llmDraft.id
                            ? 'mg-btn--primary'
                            : ''
                        }`}
                        onClick={() =>
                          controller.updateSettings((prev) => ({
                            ...prev,
                            activeExtractPresetId: llmDraft.id,
                          }))
                        }
                      >
                        <Sparkles size={12} />
                        {settings.activeExtractPresetId === llmDraft.id
                          ? '已设为抽取模型'
                          : '设为抽取模型'}
                      </button>
                    </div>

                    <div class="mg-row" style={{ gap: '6px' }}>
                      <button
                        type="button"
                        class="mg-btn mg-btn--xs"
                        onClick={() => handleDuplicateLlmPreset(llmDraft)}
                      >
                        <Copy size={12} />
                        复制
                      </button>
                      <button
                        type="button"
                        class="mg-btn mg-btn--xs mg-btn--danger"
                        onClick={() => controller.deleteLlmPreset(llmDraft.id)}
                      >
                        <Trash2 size={12} />
                        删除
                      </button>
                    </div>
                  </div>

                  <div class="mg-form-grid mg-form-grid--mobile-2col">
                    {/* 1. 渠道名 */}
                    <div class="mg-field mg-mobile-full">
                      <label class="mg-label">1. 渠道名</label>
                      <input
                        type="text"
                        class="mg-input"
                        value={llmDraft.name}
                        onInput={(e) =>
                          setLlmDraft({ ...llmDraft, name: (e.target as HTMLInputElement).value })
                        }
                      />
                    </div>

                    {/* 协议选择 */}
                    <div class="mg-field mg-mobile-full">
                      <label class="mg-label">请求协议</label>
                      <select
                        class="mg-select"
                        value={llmDraft.protocol}
                        onChange={(e) =>
                          setLlmDraft({
                            ...llmDraft,
                            protocol: (e.target as HTMLSelectElement).value as ApiProtocol,
                          })
                        }
                      >
                        <option value="openai">OpenAI 兼容（/v1/chat/completions）</option>
                        <option value="gemini">Google Gemini 原生协议</option>
                        <option value="anthropic">Anthropic Messages 协议</option>
                        <option value="st_profile">ST Connection Profile（CORS 跨域兜底）</option>
                      </select>
                    </div>

                    {llmDraft.protocol === 'st_profile' && (
                      <div class="mg-field mg-form-span-2">
                        <label class="mg-label">绑定 SillyTavern Connection Profile</label>
                        <select
                          class="mg-select"
                          value={llmDraft.stProfileId ?? ''}
                          onChange={(e) =>
                            setLlmDraft({
                              ...llmDraft,
                              stProfileId: (e.target as HTMLSelectElement).value || undefined,
                            })
                          }
                        >
                          <option value="">选择宿主 Connection Profile…</option>
                          {stProfiles.map((p) => (
                            <option key={p.id} value={p.id}>
                              {p.name} ({p.id})
                            </option>
                          ))}
                        </select>
                      </div>
                    )}

                    {/* 2. API 地址 */}
                    <div class="mg-field mg-form-span-2">
                      <label class="mg-label">2. API 地址（Base URL）</label>
                      <input
                        type="text"
                        class="mg-input mg-mono"
                        placeholder="https://api.openai.com/v1"
                        value={llmDraft.baseUrl}
                        onInput={(e) =>
                          setLlmDraft({
                            ...llmDraft,
                            baseUrl: (e.target as HTMLInputElement).value,
                          })
                        }
                      />
                    </div>

                    {/* 3. API 密钥 */}
                    <div class="mg-field mg-form-span-2">
                      <label class="mg-label">3. API 密钥</label>
                      <div class="mg-row">
                        <input
                          type={showLlmKey ? 'text' : 'password'}
                          class="mg-input mg-mono"
                          placeholder="sk-..."
                          value={llmDraft.apiKey}
                          onInput={(e) =>
                            setLlmDraft({
                              ...llmDraft,
                              apiKey: (e.target as HTMLInputElement).value,
                            })
                          }
                        />
                        <button
                          type="button"
                          class="mg-icon-btn"
                          title={showLlmKey ? '隐藏密钥' : '显示密钥'}
                          onClick={() => setShowLlmKey((v) => !v)}
                        >
                          {showLlmKey ? <EyeOff size={14} /> : <Eye size={14} />}
                        </button>
                      </div>
                    </div>

                    {/* 4. 模型 + 拉取列表 */}
                    <div class="mg-field mg-form-span-2">
                      <label class="mg-label">
                        <span>4. 模型</span>
                        <span class="mg-hint">可手填或一键拉取远端可用模型</span>
                      </label>
                      <div class="mg-row">
                        <input
                          type="text"
                          class="mg-input mg-mono"
                          placeholder="gpt-4o-mini / gemini-2.5-flash / deepseek-chat"
                          value={llmDraft.model}
                          onInput={(e) =>
                            setLlmDraft({
                              ...llmDraft,
                              model: (e.target as HTMLInputElement).value,
                            })
                          }
                        />
                        <button
                          type="button"
                          class="mg-btn mg-btn--sm"
                          disabled={fetchingLlmModels}
                          onClick={handleFetchLlmModels}
                        >
                          <RefreshCw size={13} class={fetchingLlmModels ? 'mg-spin' : ''} />
                          拉取模型列表
                        </button>
                      </div>
                      {llmModels.length > 0 && (
                        <div class="mg-col" style={{ gap: '6px', marginTop: '6px' }}>
                          <div class="mg-row mg-mobile-stack-row">
                            <input
                              type="text"
                              class="mg-input"
                              placeholder={`筛选已拉取的 ${llmModels.length} 个模型…`}
                              value={llmModelFilter}
                              onInput={(e) =>
                                setLlmModelFilter((e.target as HTMLInputElement).value)
                              }
                            />
                            <select
                              class="mg-select mg-mono"
                              value={llmDraft.model}
                              onChange={(e) =>
                                setLlmDraft({
                                  ...llmDraft,
                                  model: (e.target as HTMLSelectElement).value,
                                })
                              }
                            >
                              <option value="">从列表快速选用…</option>
                              {filteredLlmModels.map((m) => (
                                <option key={m} value={m}>
                                  {m}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>
                      )}
                    </div>

                    {/* 5. 温度 */}
                    <div class="mg-field">
                      <label class="mg-label">
                        <span>5. 温度（Temperature）</span>
                        <span class="mg-hint">留空则不传</span>
                      </label>
                      <input
                        type="number"
                        step="0.05"
                        min="0"
                        max="2"
                        class="mg-input mg-mono"
                        placeholder="留空不传"
                        value={llmDraft.temperature === null ? '' : llmDraft.temperature}
                        onInput={(e) => {
                          const raw = (e.target as HTMLInputElement).value.trim();
                          setLlmDraft({
                            ...llmDraft,
                            temperature: raw === '' ? null : Number(raw),
                          });
                        }}
                      />
                    </div>

                    {/* 6. 最大 token */}
                    <div class="mg-field">
                      <label class="mg-label">6. 最大 Token</label>
                      <input
                        type="number"
                        min="128"
                        step="128"
                        class="mg-input mg-mono"
                        value={llmDraft.maxTokens}
                        onInput={(e) =>
                          setLlmDraft({
                            ...llmDraft,
                            maxTokens: Math.max(128, Number((e.target as HTMLInputElement).value) || 2048),
                          })
                        }
                      />
                    </div>

                    {/* 7. 超时(s) */}
                    <div class="mg-field">
                      <label class="mg-label">7. 超时（秒）</label>
                      <input
                        type="number"
                        min="5"
                        max="600"
                        class="mg-input mg-mono"
                        value={llmDraft.timeoutSec}
                        onInput={(e) =>
                          setLlmDraft({
                            ...llmDraft,
                            timeoutSec: Math.max(5, Number((e.target as HTMLInputElement).value) || 60),
                          })
                        }
                      />
                    </div>

                    {/* 8. 思考强度 */}
                    <div class="mg-field">
                      <label class="mg-label">8. 思考强度</label>
                      <select
                        class="mg-select"
                        value={llmDraft.thinkingEffort}
                        onChange={(e) =>
                          setLlmDraft({
                            ...llmDraft,
                            thinkingEffort: (e.target as HTMLSelectElement)
                              .value as ThinkingEffort,
                          })
                        }
                      >
                        {THINKING_EFFORT_OPTIONS.map((opt) => (
                          <option key={opt} value={opt}>
                            {THINKING_EFFORT_LABELS[opt]}
                          </option>
                        ))}
                      </select>
                    </div>

                    {/* 9. 流式传输开关 */}
                    <div class="mg-field mg-form-span-2">
                      <div class="mg-row-between">
                        <div>
                          <div class="mg-label">9. 流式传输（Stream SSE）</div>
                          <div class="mg-hint">
                            推荐开启，避免长 JSON 图谱抽取触发反代网关 524 超时，且自动过滤推理思维链。
                          </div>
                        </div>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={llmDraft.stream}
                          class={`mg-switch ${llmDraft.stream ? 'mg-switch--on' : ''}`}
                          onClick={() => setLlmDraft({ ...llmDraft, stream: !llmDraft.stream })}
                        >
                          <span class="mg-switch-thumb" />
                        </button>
                      </div>
                    </div>

                    {/* 10. 排除参数 */}
                    <div class="mg-field mg-form-span-2">
                      <label class="mg-label">
                        <span>10. 排除参数（逗号分隔）</span>
                        <span class="mg-hint">发送前自动从请求体剥离对应键</span>
                      </label>
                      <input
                        type="text"
                        class="mg-input mg-mono"
                        placeholder="temperature, reasoning_effort, thinking"
                        value={llmDraft.excludedParams}
                        onInput={(e) =>
                          setLlmDraft({
                            ...llmDraft,
                            excludedParams: (e.target as HTMLInputElement).value,
                          })
                        }
                      />
                    </div>
                  </div>

                  {llmTestResult && (
                    <div
                      class={`mg-alert ${llmTestResult.ok ? 'mg-alert--success' : 'mg-alert--danger'}`}
                      style={{ marginTop: '14px' }}
                    >
                      {llmTestResult.ok ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
                      <div>
                        <strong>
                          {llmTestResult.ok ? '连通测试通过' : '连通测试失败'} ·{' '}
                          <span class="mg-mono">{llmTestResult.latencyMs}ms</span>
                        </strong>
                        <div>{llmTestResult.detail}</div>
                      </div>
                    </div>
                  )}

                  <div class="mg-row-between mg-preset-footer-actions" style={{ marginTop: '16px' }}>
                    <button
                      type="button"
                      class="mg-btn"
                      disabled={testingLlm}
                      onClick={handleTestLlm}
                    >
                      {testingLlm ? <Loader2 size={14} class="mg-spin" /> : <Wifi size={14} />}
                      测试连通性
                    </button>
                    <button
                      type="button"
                      class="mg-btn mg-btn--primary"
                      onClick={handleSaveLlmDraft}
                    >
                      <Save size={14} />
                      保存此副 API 预设
                    </button>
                  </div>
                </div>
              ) : (
                <div class="mg-card" style={{ padding: '28px', color: 'var(--mg-ink-muted)' }}>
                  请在左侧新增或选择一个副模型渠道预设进行编辑。
                </div>
              )}
            </div>
          </>
        )}

        {/* ============================================================
            SECTION 2: 检索与召回增强（Embedding / Rerank / Query 重写 / Decision 决策裁判）
           ============================================================ */}
        {section === 'embedding' && (
          <>
            <div class="mg-card mg-mode-panel">
              <div class="mg-row-between" style={{ flexWrap: 'wrap', gap: '8px' }}>
                <div>
                  <h2 class="mg-section-heading" style={{ marginBottom: '2px' }}>
                    记忆模式
                  </h2>
                  <p class="mg-hint" style={{ margin: 0 }}>
                    一键切换常用召回组合，下方子标签仍可随时精细微调
                  </p>
                </div>
                <span
                  class={`mg-badge ${
                    currentMemoryMode === 'custom' ? 'mg-badge--loop' : 'mg-badge--entity'
                  }`}
                >
                  当前：{getMemoryModeLabel(currentMemoryMode)}
                </span>
              </div>

              <div class="mg-mode-grid" role="group" aria-label="记忆模式选择">
                {MEMORY_MODE_DESCRIPTORS.map((descriptor) => {
                  const isSelected = currentMemoryMode === descriptor.id;
                  return (
                    <button
                      key={descriptor.id}
                      type="button"
                      aria-pressed={isSelected}
                      class={`mg-mode-card ${isSelected ? 'mg-mode-card--active' : ''}`}
                      onClick={() => handleSelectMemoryMode(descriptor.id)}
                    >
                      <div class="mg-mode-card-head">
                        <span class="mg-mode-card-title">{descriptor.label}</span>
                        <span
                          class={`mg-badge ${
                            isSelected ? 'mg-badge--success' : 'mg-mode-card-tag'
                          }`}
                        >
                          {descriptor.tag}
                        </span>
                      </div>
                      <div class="mg-mode-card-desc">{descriptor.summary}</div>
                      <div class="mg-mode-card-meta mg-mono">{descriptor.latencyHint}</div>
                    </button>
                  );
                })}
              </div>

              {memoryModeNotice && (
                <div
                  class={`mg-alert ${
                    memoryModeNotice.focusTab ? 'mg-alert--warning' : 'mg-alert--info'
                  }`}
                  style={{
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                  }}
                >
                  <div class="mg-row" style={{ gap: '8px', flex: 1, minWidth: '200px' }}>
                    <AlertTriangle size={14} style={{ flexShrink: 0 }} />
                    <span>{memoryModeNotice.text}</span>
                  </div>
                  {memoryModeNotice.focusTab === 'llm' && (
                    <button
                      type="button"
                      class="mg-btn mg-btn--sm"
                      onClick={() => {
                        setMemoryModeNotice(null);
                        setSection('llm');
                      }}
                    >
                      前往副 API 预设库
                      <ArrowRight size={13} />
                    </button>
                  )}
                </div>
              )}

              <p class="mg-hint mg-mode-footnote">
                已激活的 Embedding 向量渠道在以上全部模式中均会自动参与语义检索，切换模式不会删除任何已保存预设。
              </p>
            </div>

            <div class="mg-subtabs" role="tablist" aria-label="检索与召回增强子模块">
              <button
                type="button"
                role="tab"
                aria-selected={retrievalTab === 'embedding'}
                class={`mg-subtab ${retrievalTab === 'embedding' ? 'mg-subtab--active' : ''}`}
                onClick={() => setRetrievalTab('embedding')}
              >
                <Database size={14} />
                <span>Embedding（向量化）</span>
                <span
                  class={`mg-subtab-dot ${hasActiveEmbedding ? 'mg-subtab-dot--on' : ''}`}
                  title={hasActiveEmbedding ? '已激活向量渠道' : '未激活（可选）'}
                />
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={retrievalTab === 'rerank'}
                class={`mg-subtab ${retrievalTab === 'rerank' ? 'mg-subtab--active' : ''}`}
                onClick={() => setRetrievalTab('rerank')}
              >
                <ArrowUpDown size={14} />
                <span>Rerank（重排）</span>
                <span
                  class={`mg-subtab-dot ${hasActiveRerankPreset ? 'mg-subtab-dot--on' : ''}`}
                  title={hasActiveRerankPreset ? '已激活重排渠道' : '未激活（可选）'}
                />
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={retrievalTab === 'rewrite'}
                class={`mg-subtab ${retrievalTab === 'rewrite' ? 'mg-subtab--active' : ''}`}
                onClick={() => setRetrievalTab('rewrite')}
              >
                <Sparkles size={14} />
                <span>Query 重写（图谱规划）</span>
                <span
                  class={`mg-subtab-dot ${
                    settings.retrieval.queryRewriteEnabled
                      ? effectiveRewritePreset
                        ? 'mg-subtab-dot--on'
                        : 'mg-subtab-dot--warn'
                      : ''
                  }`}
                  title={
                    settings.retrieval.queryRewriteEnabled
                      ? effectiveRewritePreset
                        ? `已启用 · 使用 ${effectiveRewritePreset.name}`
                        : '已启用开关但缺少可用副模型预设'
                      : '未启用（可选）'
                  }
                />
              </button>

              <button
                type="button"
                role="tab"
                aria-selected={retrievalTab === 'decision'}
                class={`mg-subtab ${retrievalTab === 'decision' ? 'mg-subtab--active' : ''}`}
                onClick={() => setRetrievalTab('decision')}
              >
                <Zap size={14} />
                <span>Decision 决策裁判</span>
                <span
                  class={`mg-subtab-dot ${
                    settings.retrieval.decisionEnabled
                      ? effectiveDecisionPreset
                        ? 'mg-subtab-dot--on'
                        : 'mg-subtab-dot--warn'
                      : ''
                  }`}
                  title={
                    settings.retrieval.decisionEnabled
                      ? effectiveDecisionPreset
                        ? `已启用 · 使用 ${effectiveDecisionPreset.name}`
                        : '已启用开关但缺少可用副模型预设'
                      : '未启用（可选）'
                  }
                />
              </button>
            </div>

            {retrievalTab === 'embedding' && (
              <>
                <div class="mg-row-between" style={{ flexWrap: 'wrap' }}>
                  <div>
                    <h2 class="mg-section-heading">Embedding 向量化预设库（可选）</h2>
                    <p class="mg-hint" style={{ margin: 0 }}>
                      为实体、事件与原句片段生成语义向量，与 BM25 + 异构图 PPR 共同驱动远期多跳召回；未配置时自动平滑退化为纯词法 + 图扩散。
                    </p>
                  </div>
                  <button
                    type="button"
                    class="mg-btn mg-btn--accent"
                    onClick={handleAddEmbPreset}
                  >
                    <Plus size={14} />
                    新增 Embedding 预设
                  </button>
                </div>

                <div class="mg-preset-layout">
                  <div class="mg-col mg-preset-list">
                    {settings.embeddingPresets.length === 0 ? (
                      <div class="mg-card" style={{ padding: '20px 16px', textAlign: 'center' }}>
                        <div class="mg-serif" style={{ fontWeight: 700, marginBottom: '6px' }}>
                          尚未配置向量渠道（可选）
                        </div>
                        <p class="mg-hint" style={{ margin: '0 0 12px' }}>
                          配置后可显著提升远期同义语义召回精度。
                        </p>
                        <button
                          type="button"
                          class="mg-btn mg-btn--sm mg-btn--accent"
                          onClick={handleAddEmbPreset}
                        >
                          <Plus size={13} />
                          新增渠道
                        </button>
                      </div>
                    ) : (
                      <>
                        {settings.embeddingPresets.map((preset) => {
                          const isActive = settings.activeEmbeddingPresetId === preset.id;
                          const isSelected = selectedEmbId === preset.id;
                          return (
                            <button
                              key={preset.id}
                              type="button"
                              class={`mg-preset-card ${isSelected ? 'mg-preset-card--selected' : ''}`}
                              onClick={() => setSelectedEmbId(preset.id)}
                            >
                              <div class="mg-row-between">
                                <strong style={{ fontSize: '13.5px' }}>{preset.name}</strong>
                                {isActive && <span class="mg-badge mg-badge--entity">已激活</span>}
                              </div>
                              <div class="mg-mono mg-hint" style={{ fontSize: '11.5px' }}>
                                {preset.model || '未填写模型'}
                              </div>
                            </button>
                          );
                        })}
                        <button
                          type="button"
                          class="mg-preset-add-card"
                          onClick={handleAddEmbPreset}
                        >
                          <Plus size={16} />
                          <span>新增渠道</span>
                        </button>
                      </>
                    )}
                  </div>

                  {embDraft ? (
                    <div class="mg-card mg-preset-editor" style={{ padding: '18px 20px' }}>
                      <div class="mg-row-between mg-preset-top-actions" style={{ marginBottom: '14px' }}>
                        <button
                          type="button"
                          class={`mg-btn mg-btn--xs mg-preset-activate-btn ${
                            settings.activeEmbeddingPresetId === embDraft.id
                              ? 'mg-btn--primary'
                              : ''
                          }`}
                          onClick={() =>
                            controller.updateSettings((prev) => ({
                              ...prev,
                              activeEmbeddingPresetId:
                                prev.activeEmbeddingPresetId === embDraft.id ? null : embDraft.id,
                            }))
                          }
                        >
                          <Zap size={12} />
                          {settings.activeEmbeddingPresetId === embDraft.id
                            ? '已激活（点击停用）'
                            : '设为当前 Embedding 渠道'}
                        </button>

                        <button
                          type="button"
                          class="mg-btn mg-btn--xs mg-btn--danger"
                          onClick={() => controller.deleteEmbeddingPreset(embDraft.id)}
                        >
                          <Trash2 size={12} />
                          删除
                        </button>
                      </div>

                      <div class="mg-form-grid mg-form-grid--mobile-2col">
                        <div class="mg-field mg-form-span-2">
                          <label class="mg-label">渠道名</label>
                          <input
                            type="text"
                            class="mg-input"
                            value={embDraft.name}
                            onInput={(e) =>
                              setEmbDraft({ ...embDraft, name: (e.target as HTMLInputElement).value })
                            }
                          />
                        </div>

                        <div class="mg-field mg-form-span-2">
                          <label class="mg-label">API 地址（Base URL）</label>
                          <input
                            type="text"
                            class="mg-input mg-mono"
                            placeholder="https://api.openai.com/v1"
                            value={embDraft.baseUrl}
                            onInput={(e) =>
                              setEmbDraft({
                                ...embDraft,
                                baseUrl: (e.target as HTMLInputElement).value,
                              })
                            }
                          />
                        </div>

                        <div class="mg-field mg-form-span-2">
                          <label class="mg-label">API 密钥</label>
                          <div class="mg-row">
                            <input
                              type={showEmbKey ? 'text' : 'password'}
                              class="mg-input mg-mono"
                              placeholder="sk-..."
                              value={embDraft.apiKey}
                              onInput={(e) =>
                                setEmbDraft({
                                  ...embDraft,
                                  apiKey: (e.target as HTMLInputElement).value,
                                })
                              }
                            />
                            <button
                              type="button"
                              class="mg-icon-btn"
                              onClick={() => setShowEmbKey((v) => !v)}
                            >
                              {showEmbKey ? <EyeOff size={14} /> : <Eye size={14} />}
                            </button>
                          </div>
                        </div>

                        <div class="mg-field mg-form-span-2">
                          <label class="mg-label">Embedding 模型</label>
                          <div class="mg-row">
                            <input
                              type="text"
                              class="mg-input mg-mono"
                              placeholder="text-embedding-3-small / BAAI/bge-m3"
                              value={embDraft.model}
                              onInput={(e) =>
                                setEmbDraft({
                                  ...embDraft,
                                  model: (e.target as HTMLInputElement).value,
                                })
                              }
                            />
                            <button
                              type="button"
                              class="mg-btn mg-btn--sm"
                              disabled={fetchingEmbModels}
                              onClick={handleFetchEmbModels}
                            >
                              <RefreshCw size={13} class={fetchingEmbModels ? 'mg-spin' : ''} />
                              拉取模型
                            </button>
                          </div>
                          {embModels.length > 0 && (
                            <select
                              class="mg-select mg-mono"
                              style={{ marginTop: '6px' }}
                              value={embDraft.model}
                              onChange={(e) =>
                                setEmbDraft({
                                  ...embDraft,
                                  model: (e.target as HTMLSelectElement).value,
                                })
                              }
                            >
                              <option value="">选择拉取到的模型…</option>
                              {embModels.map((m) => (
                                <option key={m} value={m}>
                                  {m}
                                </option>
                              ))}
                            </select>
                          )}
                        </div>

                        <div class="mg-field">
                          <label class="mg-label">超时（秒）</label>
                          <input
                            type="number"
                            min="5"
                            max="300"
                            class="mg-input mg-mono"
                            value={embDraft.timeoutSec}
                            onInput={(e) =>
                              setEmbDraft({
                                ...embDraft,
                                timeoutSec: Math.max(
                                  5,
                                  Number((e.target as HTMLInputElement).value) || 30,
                                ),
                              })
                            }
                          />
                        </div>

                        <div class="mg-field">
                          <label class="mg-label">
                            <span>可选维度（Dimensions）</span>
                            <span class="mg-hint">留空默认</span>
                          </label>
                          <input
                            type="number"
                            min="64"
                            step="64"
                            class="mg-input mg-mono"
                            placeholder="如 1024 / 1536"
                            value={embDraft.dimensions ?? ''}
                            onInput={(e) => {
                              const raw = (e.target as HTMLInputElement).value.trim();
                              setEmbDraft({
                                ...embDraft,
                                dimensions: raw === '' ? null : Number(raw),
                              });
                            }}
                          />
                        </div>

                        <div class="mg-field mg-form-span-2">
                          <label class="mg-label">排除参数（逗号分隔）</label>
                          <input
                            type="text"
                            class="mg-input mg-mono"
                            placeholder="dimensions, encoding_format"
                            value={embDraft.excludedParams}
                            onInput={(e) =>
                              setEmbDraft({
                                ...embDraft,
                                excludedParams: (e.target as HTMLInputElement).value,
                              })
                            }
                          />
                        </div>
                      </div>

                      {embTestResult && (
                        <div
                          class={`mg-alert ${embTestResult.ok ? 'mg-alert--success' : 'mg-alert--danger'}`}
                          style={{ marginTop: '14px' }}
                        >
                          {embTestResult.ok ? <CheckCircle2 size={15} /> : <AlertTriangle size={15} />}
                          <div>
                            <strong>
                              {embTestResult.ok ? '向量连通正常' : '连通失败'} ·{' '}
                              <span class="mg-mono">{embTestResult.latencyMs}ms</span>
                              {embTestResult.dimensions ? (
                                <span class="mg-badge mg-badge--entity mg-mono" style={{ marginLeft: '8px' }}>
                                  返回维度 {embTestResult.dimensions}
                                </span>
                              ) : null}
                            </strong>
                            <div>{embTestResult.detail}</div>
                          </div>
                        </div>
                      )}

                      <div class="mg-row-between mg-preset-footer-actions" style={{ marginTop: '16px' }}>
                        <button
                          type="button"
                          class="mg-btn"
                          disabled={testingEmb}
                          onClick={handleTestEmb}
                        >
                          {testingEmb ? <Loader2 size={14} class="mg-spin" /> : <Wifi size={14} />}
                          测试连通性
                        </button>
                        <button
                          type="button"
                          class="mg-btn mg-btn--primary"
                          onClick={handleSaveEmbDraft}
                        >
                          <Save size={14} />
                          保存 Embedding 预设
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div class="mg-card" style={{ padding: '28px', color: 'var(--mg-ink-muted)' }}>
                      请在左侧新增或选择一个 Embedding 预设进行配置。
                    </div>
                  )}
                </div>
              </>
            )}

            {retrievalTab === 'rerank' && (
              <>
                <div class="mg-row-between" style={{ flexWrap: 'wrap' }}>
                  <div>
                    <h2 class="mg-section-heading">Rerank 重排预设库（可选）</h2>
                    <p class="mg-hint" style={{ margin: 0 }}>
                      兼容 OpenAI / Cohere / SiliconFlow / Jina 等标准 <code class="mg-mono">/rerank</code> 接口，仅对远期候选事件与原句语义精排并按阈值滤噪，绝不裁掉截断连续桥、在场实体认知差与因果补齐；无远期截断时自动跳过。
                    </p>
                  </div>
                  <button
                    type="button"
                    class="mg-btn mg-btn--accent"
                    onClick={handleAddRerankPreset}
                  >
                    <Plus size={14} />
                    新增 Rerank 预设
                  </button>
                </div>

                <div class="mg-preset-layout">
                  <div class="mg-col mg-preset-list">
                    {settings.rerankPresets.length === 0 ? (
                      <div class="mg-card" style={{ padding: '20px 16px', textAlign: 'center' }}>
                        <div class="mg-serif" style={{ fontWeight: 700, marginBottom: '6px' }}>
                          尚未配置 Rerank 渠道（可选）
                        </div>
                        <p class="mg-hint" style={{ margin: '0 0 12px' }}>
                          配置后可对远期候选记忆进行交叉编码器精排与阈值滤噪。
                        </p>
                        <button
                          type="button"
                          class="mg-btn mg-btn--sm mg-btn--accent"
                          onClick={handleAddRerankPreset}
                        >
                          <Plus size={13} />
                          新增渠道
                        </button>
                      </div>
                    ) : (
                      <>
                        {settings.rerankPresets.map((preset) => {
                          const isActive = settings.activeRerankPresetId === preset.id;
                          const isSelected = selectedRerankId === preset.id;
                          return (
                            <button
                              key={preset.id}
                              type="button"
                              class={`mg-preset-card ${isSelected ? 'mg-preset-card--selected' : ''}`}
                              onClick={() => setSelectedRerankId(preset.id)}
                            >
                              <div class="mg-row-between">
                                <strong style={{ fontSize: '13.5px' }}>{preset.name}</strong>
                                {isActive && <span class="mg-badge mg-badge--entity">已激活</span>}
                              </div>
                              <div class="mg-mono mg-hint" style={{ fontSize: '11.5px' }}>
                                {preset.model || '未填写模型'}
                              </div>
                            </button>
                          );
                        })}
                        <button
                          type="button"
                          class="mg-preset-add-card"
                          onClick={handleAddRerankPreset}
                        >
                          <Plus size={16} />
                          <span>新增渠道</span>
                        </button>
                      </>
                    )}
                  </div>

                  {rerankDraft ? (
                    <div class="mg-card mg-preset-editor" style={{ padding: '18px 20px' }}>
                      <div class="mg-row-between mg-preset-top-actions" style={{ marginBottom: '14px' }}>
                        <button
                          type="button"
                          class={`mg-btn mg-btn--xs mg-preset-activate-btn ${
                            settings.activeRerankPresetId === rerankDraft.id
                              ? 'mg-btn--primary'
                              : ''
                          }`}
                          onClick={() =>
                            controller.updateSettings((prev) => ({
                              ...prev,
                              activeRerankPresetId:
                                prev.activeRerankPresetId === rerankDraft.id
                                  ? null
                                  : rerankDraft.id,
                            }))
                          }
                        >
                          <Zap size={12} />
                          {settings.activeRerankPresetId === rerankDraft.id
                            ? '已激活（点击停用）'
                            : '设为当前 Rerank 渠道'}
                        </button>

                        <button
                          type="button"
                          class="mg-btn mg-btn--xs mg-btn--danger"
                          onClick={() => controller.deleteRerankPreset(rerankDraft.id)}
                        >
                          <Trash2 size={12} />
                          删除
                        </button>
                      </div>

                      <div class="mg-form-grid mg-form-grid--mobile-2col">
                        <div class="mg-field mg-form-span-2">
                          <label class="mg-label">渠道名</label>
                          <input
                            type="text"
                            class="mg-input"
                            value={rerankDraft.name}
                            onInput={(e) =>
                              setRerankDraft({
                                ...rerankDraft,
                                name: (e.target as HTMLInputElement).value,
                              })
                            }
                          />
                        </div>

                        <div class="mg-field mg-form-span-2">
                          <label class="mg-label">API 地址（Base URL）</label>
                          <input
                            type="text"
                            class="mg-input mg-mono"
                            placeholder="https://api.siliconflow.cn/v1"
                            value={rerankDraft.baseUrl}
                            onInput={(e) =>
                              setRerankDraft({
                                ...rerankDraft,
                                baseUrl: (e.target as HTMLInputElement).value,
                              })
                            }
                          />
                        </div>

                        <div class="mg-field mg-form-span-2">
                          <label class="mg-label">API 密钥</label>
                          <div class="mg-row">
                            <input
                              type={showRerankKey ? 'text' : 'password'}
                              class="mg-input mg-mono"
                              placeholder="sk-..."
                              value={rerankDraft.apiKey}
                              onInput={(e) =>
                                setRerankDraft({
                                  ...rerankDraft,
                                  apiKey: (e.target as HTMLInputElement).value,
                                })
                              }
                            />
                            <button
                              type="button"
                              class="mg-icon-btn"
                              title={showRerankKey ? '隐藏密钥' : '显示密钥'}
                              onClick={() => setShowRerankKey((v) => !v)}
                            >
                              {showRerankKey ? <EyeOff size={14} /> : <Eye size={14} />}
                            </button>
                          </div>
                        </div>

                        <div class="mg-field mg-form-span-2">
                          <label class="mg-label">Rerank 模型</label>
                          <div class="mg-row">
                            <input
                              type="text"
                              class="mg-input mg-mono"
                              placeholder="BAAI/bge-reranker-v2-m3"
                              value={rerankDraft.model}
                              onInput={(e) =>
                                setRerankDraft({
                                  ...rerankDraft,
                                  model: (e.target as HTMLInputElement).value,
                                })
                              }
                            />
                            <button
                              type="button"
                              class="mg-btn mg-btn--sm"
                              disabled={fetchingRerankModels}
                              onClick={handleFetchRerankModels}
                            >
                              <RefreshCw size={13} class={fetchingRerankModels ? 'mg-spin' : ''} />
                              拉取模型
                            </button>
                          </div>
                          {rerankModels.length > 0 && (
                            <select
                              class="mg-select mg-mono"
                              style={{ marginTop: '6px' }}
                              value={rerankDraft.model}
                              onChange={(e) =>
                                setRerankDraft({
                                  ...rerankDraft,
                                  model: (e.target as HTMLSelectElement).value,
                                })
                              }
                            >
                              <option value="">选择拉取到的模型…</option>
                              {rerankModels.map((m) => (
                                <option key={m} value={m}>
                                  {m}
                                </option>
                              ))}
                            </select>
                          )}
                        </div>

                        <div class="mg-field">
                          <label class="mg-label">
                            <span>最大返回数（Top N）</span>
                            <span class="mg-hint">整数 ≥ 1</span>
                          </label>
                          <input
                            type="number"
                            min="1"
                            max="200"
                            step="1"
                            class="mg-input mg-mono"
                            value={rerankDraft.topN}
                            onInput={(e) => {
                              const raw = Number((e.target as HTMLInputElement).value);
                              setRerankDraft({
                                ...rerankDraft,
                                topN: Number.isFinite(raw) ? Math.max(1, Math.round(raw)) : 20,
                              });
                            }}
                          />
                        </div>

                        <div class="mg-field">
                          <label class="mg-label">超时（秒）</label>
                          <input
                            type="number"
                            min="5"
                            max="300"
                            class="mg-input mg-mono"
                            value={rerankDraft.timeoutSec}
                            onInput={(e) =>
                              setRerankDraft({
                                ...rerankDraft,
                                timeoutSec: Math.max(
                                  5,
                                  Number((e.target as HTMLInputElement).value) || 30,
                                ),
                              })
                            }
                          />
                        </div>

                        <div class="mg-field mg-form-span-2">
                          <label class="mg-label">
                            <span>相关性阈值（Score Threshold）</span>
                            <span class="mg-mono" style={{ fontWeight: 700 }}>
                              {rerankDraft.scoreThreshold.toFixed(2)}
                            </span>
                          </label>
                          <div class="mg-row">
                            <input
                              type="range"
                              class="mg-range"
                              min={0}
                              max={1}
                              step={0.01}
                              value={rerankDraft.scoreThreshold}
                              onInput={(e) => {
                                const raw = Number((e.target as HTMLInputElement).value);
                                setRerankDraft({
                                  ...rerankDraft,
                                  scoreThreshold: Number.isFinite(raw)
                                    ? Math.min(1, Math.max(0, raw))
                                    : 0.15,
                                });
                              }}
                            />
                            <input
                              type="number"
                              class="mg-input mg-mono"
                              style={{ width: '88px' }}
                              min={0}
                              max={1}
                              step={0.01}
                              value={rerankDraft.scoreThreshold}
                              onInput={(e) => {
                                const str = (e.target as HTMLInputElement).value.trim();
                                if (str === '') return;
                                const raw = Number(str);
                                if (!Number.isFinite(raw)) return;
                                setRerankDraft({
                                  ...rerankDraft,
                                  scoreThreshold: Math.min(1, Math.max(0, raw)),
                                });
                              }}
                            />
                          </div>
                        </div>

                        <div class="mg-field mg-form-span-2">
                          <label class="mg-label">排除参数（逗号分隔）</label>
                          <input
                            type="text"
                            class="mg-input mg-mono"
                            placeholder="return_documents, top_n"
                            value={rerankDraft.excludedParams}
                            onInput={(e) =>
                              setRerankDraft({
                                ...rerankDraft,
                                excludedParams: (e.target as HTMLInputElement).value,
                              })
                            }
                          />
                        </div>
                      </div>

                      {rerankTestResult && (
                        <div
                          class={`mg-alert ${rerankTestResult.ok ? 'mg-alert--success' : 'mg-alert--danger'}`}
                          style={{ marginTop: '14px' }}
                        >
                          {rerankTestResult.ok ? (
                            <CheckCircle2 size={15} />
                          ) : (
                            <AlertTriangle size={15} />
                          )}
                          <div>
                            <strong>
                              {rerankTestResult.ok ? 'Rerank 连通正常' : '连通失败'} ·{' '}
                              <span class="mg-mono">{rerankTestResult.latencyMs}ms</span>
                            </strong>
                            <div>{rerankTestResult.detail}</div>
                          </div>
                        </div>
                      )}

                      <div class="mg-row-between mg-preset-footer-actions" style={{ marginTop: '16px' }}>
                        <button
                          type="button"
                          class="mg-btn"
                          disabled={testingRerank}
                          onClick={handleTestRerank}
                        >
                          {testingRerank ? (
                            <Loader2 size={14} class="mg-spin" />
                          ) : (
                            <Wifi size={14} />
                          )}
                          测试连通性
                        </button>
                        <button
                          type="button"
                          class="mg-btn mg-btn--primary"
                          onClick={handleSaveRerankDraft}
                        >
                          <Save size={14} />
                          保存此 Rerank 预设
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div class="mg-card" style={{ padding: '28px', color: 'var(--mg-ink-muted)' }}>
                      请在左侧新增或选择一个 Rerank 预设进行配置。
                    </div>
                  )}
                </div>
              </>
            )}

            {retrievalTab === 'rewrite' && (
              <>
                <div>
                  <h2 class="mg-section-heading">Query 重写（图谱规划 · 可选）</h2>
                  <p class="mg-hint" style={{ margin: 0 }}>
                    利用轻量副模型在远期召回前规划多路查询词与目标实体，显著提升指代消解与隐性伏笔命中率。
                  </p>
                </div>

                <div class="mg-card" style={{ padding: '18px 20px' }}>
                  <div class="mg-col" style={{ gap: '14px' }}>
                    <div class="mg-row-between">
                      <div>
                        <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
                          <span class="mg-serif" style={{ fontSize: '15px', fontWeight: 700 }}>
                            启用图谱感知 Query 重写
                          </span>
                          {settings.retrieval.queryRewriteEnabled && effectiveRewritePreset && (
                            <span class="mg-badge mg-badge--success">生效中</span>
                          )}
                        </div>
                        <div class="mg-hint" style={{ marginTop: '3px' }}>
                          仅当存在远期截断楼层时触发；若重写模型超时或失败，自动平滑降级为本地语境检索。
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={settings.retrieval.queryRewriteEnabled}
                        class={`mg-switch ${
                          settings.retrieval.queryRewriteEnabled ? 'mg-switch--on' : ''
                        }`}
                        onClick={() =>
                          controller.updateSettings((prev) => ({
                            ...prev,
                            retrieval: {
                              ...prev.retrieval,
                              queryRewriteEnabled: !prev.retrieval.queryRewriteEnabled,
                            },
                          }))
                        }
                      >
                        <span class="mg-switch-thumb" />
                      </button>
                    </div>

                    <hr class="mg-divider" />

                    <div class="mg-field">
                      <label class="mg-label">
                        <span>Query 重写所用副模型预设</span>
                        <span class="mg-hint">推荐使用低延迟快速模型</span>
                      </label>
                      <select
                        class="mg-select"
                        value={settings.retrieval.queryRewritePresetId ?? ''}
                        onChange={(e) => {
                          const val = (e.target as HTMLSelectElement).value;
                          controller.updateSettings((prev) => ({
                            ...prev,
                            retrieval: {
                              ...prev.retrieval,
                              queryRewritePresetId: val ? val : null,
                            },
                          }));
                        }}
                      >
                        <option value="">
                          跟随当前抽取副模型预设（默认
                          {activeExtractPreset ? ` · ${activeExtractPreset.name}` : ''}）
                        </option>
                        {settings.llmPresets.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                            {p.model ? ` (${p.model})` : ''}
                          </option>
                        ))}
                      </select>
                    </div>

                    {settings.llmPresets.length === 0 && (
                      <div class="mg-alert mg-alert--warning">
                        <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
                        <div class="mg-row-between" style={{ flex: 1, flexWrap: 'wrap', gap: '10px' }}>
                          <span>
                            当前尚未配置任何副 API 模型预设，Query 重写需要复用「副 API 预设库」中的模型渠道。
                          </span>
                          <button
                            type="button"
                            class="mg-btn mg-btn--sm mg-btn--accent"
                            onClick={() => setSection('llm')}
                          >
                            <Cpu size={13} />
                            前往副 API 预设库
                          </button>
                        </div>
                      </div>
                    )}

                    {settings.llmPresets.length > 0 &&
                      !settings.retrieval.queryRewritePresetId &&
                      !activeExtractPreset && (
                        <div class="mg-alert mg-alert--info">
                          <Info size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
                          <div class="mg-row-between" style={{ flex: 1, flexWrap: 'wrap', gap: '10px' }}>
                            <span>
                              当前选择跟随抽取副模型，但尚未指定默认抽取预设；请在上方直接选用渠道，或前往副 API 预设库激活抽取模型。
                            </span>
                            <button
                              type="button"
                              class="mg-btn mg-btn--sm"
                              onClick={() => setSection('llm')}
                            >
                              <Cpu size={13} />
                              查看副 API 预设库
                            </button>
                          </div>
                        </div>
                      )}
                  </div>
                </div>

                <div class="mg-alert mg-alert--info">
                  <Info
                    size={15}
                    style={{ flexShrink: 0, marginTop: '2px', color: 'var(--mg-entity)' }}
                  />
                  <div>
                    <div style={{ fontWeight: 600, marginBottom: '2px' }}>
                      图谱感知重写说明
                    </div>
                    <div>
                      结合最近对话、精简实体名录与未决伏笔输出多路检索词并直接点名实体/伏笔 ID；遇到「继续」等短指令自动改看上轮剧情悬念；无远期截断时自动跳过（0 耗时 0 费用）。
                    </div>
                  </div>
                </div>
              </>
            )}

            {retrievalTab === 'decision' && (
              <>
                <div>
                  <h2 class="mg-section-heading">Decision 记忆决策裁判（可选）</h2>
                  <p class="mg-hint" style={{ margin: 0 }}>
                    在粗召回候选池基础上由快速模型做最终挑选，仅筛选记忆 ID 与触发伏笔、绝不改写原文；无远期截断时自动跳过。
                  </p>
                </div>

                <div class="mg-card" style={{ padding: '18px 20px' }}>
                  <div class="mg-col" style={{ gap: '14px' }}>
                    <div class="mg-row-between">
                      <div>
                        <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
                          <span class="mg-serif" style={{ fontSize: '15px', fontWeight: 700 }}>
                            启用 Decision 记忆决策裁判
                          </span>
                          {settings.retrieval.decisionEnabled && effectiveDecisionPreset && (
                            <span class="mg-badge mg-badge--success">生效中</span>
                          )}
                        </div>
                        <div class="mg-hint" style={{ marginTop: '3px' }}>
                          在本地 BM25/向量 + PPR 粗召回后，由快速模型一次性挑选最贴合当前剧情的远期记忆
                          ID 与已触发伏笔，绝不改写记忆原文；失败自动降级。
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-label="启用 Decision 记忆决策裁判"
                        aria-checked={settings.retrieval.decisionEnabled}
                        class={`mg-switch ${
                          settings.retrieval.decisionEnabled ? 'mg-switch--on' : ''
                        }`}
                        onClick={() =>
                          controller.updateSettings((prev) => ({
                            ...prev,
                            retrieval: {
                              ...prev.retrieval,
                              decisionEnabled: !prev.retrieval.decisionEnabled,
                            },
                          }))
                        }
                      >
                        <span class="mg-switch-thumb" />
                      </button>
                    </div>

                    <hr class="mg-divider" />

                    <div class="mg-field">
                      <label class="mg-label">
                        <span>Decision 裁判所用副模型预设</span>
                        <span class="mg-hint">支持 OpenAI / Gemini / Anthropic / ST Profile</span>
                      </label>
                      <select
                        class="mg-select"
                        value={settings.retrieval.decisionPresetId ?? ''}
                        onChange={(e) => {
                          const val = (e.target as HTMLSelectElement).value;
                          controller.updateSettings((prev) => ({
                            ...prev,
                            retrieval: {
                              ...prev.retrieval,
                              decisionPresetId: val ? val : null,
                            },
                          }));
                        }}
                      >
                        <option value="">
                          跟随当前抽取副模型预设（默认
                          {activeExtractPreset ? ` · ${activeExtractPreset.name}` : ''}）
                        </option>
                        {settings.llmPresets.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}
                            {p.model ? ` (${p.model})` : ''}
                          </option>
                        ))}
                      </select>
                    </div>

                    {settings.llmPresets.length === 0 && (
                      <div class="mg-alert mg-alert--warning">
                        <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
                        <div class="mg-row-between" style={{ flex: 1, flexWrap: 'wrap', gap: '10px' }}>
                          <span>
                            当前尚未配置任何副 API 模型预设，Decision 决策裁判需要复用「副 API
                            预设库」中的模型渠道。
                          </span>
                          <button
                            type="button"
                            class="mg-btn mg-btn--sm mg-btn--accent"
                            onClick={() => setSection('llm')}
                          >
                            <Cpu size={13} />
                            前往副 API 预设库
                          </button>
                        </div>
                      </div>
                    )}

                    {settings.llmPresets.length > 0 && !effectiveDecisionPreset && (
                      <div class="mg-alert mg-alert--info">
                        <Info size={15} style={{ flexShrink: 0, marginTop: '2px' }} />
                        <div class="mg-row-between" style={{ flex: 1, flexWrap: 'wrap', gap: '10px' }}>
                          <span>
                            {settings.retrieval.decisionPresetId
                              ? '当前绑定的副模型预设已不存在，请在上方重新选用渠道或切回跟随抽取模型。'
                              : '当前选择跟随抽取副模型，但尚未指定默认抽取预设；请在上方直接选用渠道，或前往副 API 预设库激活抽取模型。'}
                          </span>
                          <button
                            type="button"
                            class="mg-btn mg-btn--sm"
                            onClick={() => setSection('llm')}
                          >
                            <Cpu size={13} />
                            查看副 API 预设库
                          </button>
                        </div>
                      </div>
                    )}

                    <hr class="mg-divider" />

                    <div class="mg-field">
                      <label class="mg-label">
                        <span>候选记忆池上限</span>
                        <span class="mg-hint">
                          推荐 24~32 · 当前{' '}
                          <strong class="mg-mono">{settings.retrieval.decisionMaxCandidates}</strong>{' '}
                          条
                        </span>
                      </label>
                      <div class="mg-row">
                        <input
                          type="range"
                          class="mg-range"
                          min={10}
                          max={48}
                          step={1}
                          value={settings.retrieval.decisionMaxCandidates}
                          onInput={(e) => {
                            const next = Math.max(
                              10,
                              Math.min(48, Math.round(Number((e.target as HTMLInputElement).value) || 30)),
                            );
                            setDecisionMaxCandidatesInput(String(next));
                            void controller.updateSettings((prev) => ({
                              ...prev,
                              retrieval: {
                                ...prev.retrieval,
                                decisionMaxCandidates: next,
                              },
                            }));
                          }}
                        />
                        <input
                          type="number"
                          class="mg-input mg-mono"
                          style={{ width: '80px' }}
                          min={10}
                          max={48}
                          step={1}
                          value={decisionMaxCandidatesInput}
                          onInput={(e) => {
                            const raw = (e.target as HTMLInputElement).value;
                            setDecisionMaxCandidatesInput(raw);
                            const trimmed = raw.trim();
                            if (trimmed === '') return;
                            const parsed = Number(trimmed);
                            if (Number.isInteger(parsed) && parsed >= 10 && parsed <= 48) {
                              void controller.updateSettings((prev) => ({
                                ...prev,
                                retrieval: {
                                  ...prev.retrieval,
                                  decisionMaxCandidates: parsed,
                                },
                              }));
                            }
                          }}
                          onBlur={() => {
                            const parsed = Number(decisionMaxCandidatesInput.trim());
                            const clamped = Number.isFinite(parsed)
                              ? Math.min(48, Math.max(10, Math.round(parsed)))
                              : 30;
                            setDecisionMaxCandidatesInput(String(clamped));
                            if (clamped !== settings.retrieval.decisionMaxCandidates) {
                              void controller.updateSettings((prev) => ({
                                ...prev,
                                retrieval: {
                                  ...prev.retrieval,
                                  decisionMaxCandidates: clamped,
                                },
                              }));
                            }
                          }}
                        />
                      </div>
                      <div class="mg-hint">
                        送交裁判模型挑选的远期候选数量上限（范围 10~48，默认 30，推荐 24~32）。
                      </div>
                    </div>

                    <hr class="mg-divider" />

                    <div class="mg-row-between">
                      <div>
                        <div class="mg-label">允许跳过远期记忆</div>
                        <div class="mg-hint">
                          开启后，当模型判定本轮纯局部互动不需要远期历史时可跳过远期注入，但截断连续桥仍会保留。
                        </div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-label="允许跳过远期记忆"
                        aria-checked={settings.retrieval.decisionAllowSkipRecall}
                        class={`mg-switch ${
                          settings.retrieval.decisionAllowSkipRecall ? 'mg-switch--on' : ''
                        }`}
                        onClick={() =>
                          controller.updateSettings((prev) => ({
                            ...prev,
                            retrieval: {
                              ...prev.retrieval,
                              decisionAllowSkipRecall: !prev.retrieval.decisionAllowSkipRecall,
                            },
                          }))
                        }
                      >
                        <span class="mg-switch-thumb" />
                      </button>
                    </div>
                  </div>
                </div>

                <div class="mg-alert mg-alert--info">
                  <Info
                    size={15}
                    style={{ flexShrink: 0, marginTop: '2px', color: 'var(--mg-entity)' }}
                  />
                  <div>
                    <div style={{ fontWeight: 600, marginBottom: '2px' }}>推荐搭配</div>
                    <div>
                      日常主力建议「只开 Decision、关闭 Query 重写与独立
                      Rerank」以保持低延迟；超长对话或极短指令再按需配合 Query 重写。
                    </div>
                  </div>
                </div>

                {(hasActiveRerankPreset || hasHeavyDecisionThinking) && (
                  <div class="mg-alert mg-alert--info">
                    <Info
                      size={15}
                      style={{ flexShrink: 0, marginTop: '2px', color: 'var(--mg-entity)' }}
                    />
                    <div>
                      <div style={{ fontWeight: 600, marginBottom: '2px' }}>延迟提醒</div>
                      <div>
                        {hasActiveRerankPreset && hasHeavyDecisionThinking && effectiveDecisionPreset
                          ? `当前同时激活了独立 Rerank，且所选预设「${effectiveDecisionPreset.name}」的思考强度为「${THINKING_EFFORT_LABELS[effectiveDecisionPreset.thinkingEffort]}」，可能明显增加发消息前的等待时间；建议关闭独立 Rerank，改用 Flash / mini 等快模型并将思考强度设为 auto 或 minimal / low。`
                          : hasActiveRerankPreset
                            ? '当前同时激活了独立 Rerank 渠道，与 Decision 叠加会增加发消息前的等待时间；日常通常只需开启 Decision，建议关闭独立 Rerank，并选用 Flash / mini 等快模型。'
                            : effectiveDecisionPreset
                              ? `当前所选预设「${effectiveDecisionPreset.name}」的思考强度为「${THINKING_EFFORT_LABELS[effectiveDecisionPreset.thinkingEffort]}」，可能增加发消息前的等待时间；建议使用 Flash / mini 等快模型并将思考强度设为 auto 或 minimal / low。`
                              : ''}
                      </div>
                    </div>
                  </div>
                )}
              </>
            )}
          </>
        )}

        {/* ============================================================
            SECTION 3: 标签清洗与自定义保险规则 + 实时清洗预览沙盒
           ============================================================ */}
        {section === 'tags' && (
          <>
            <div class="mg-row-between" style={{ flexWrap: 'wrap' }}>
              <div>
                <h2 class="mg-section-heading">标签清洗、自定义保险规则与实时沙盒</h2>
                <p class="mg-hint" style={{ margin: 0 }}>
                  自动容错未闭合标签与嵌套结构，绝不修改原始聊天记录；抽取前剥离思维链/OOC 并安全分流变量块。
                </p>
              </div>

              {/* Scope Switcher: Global vs Character Override */}
              <div class="mg-row" style={{ gap: '6px' }}>
                <button
                  type="button"
                  class={`mg-btn mg-btn--sm ${ruleScope === 'global' ? 'mg-btn--primary' : ''}`}
                  onClick={() => setRuleScope('global')}
                >
                  全局默认规则
                </button>
                <button
                  type="button"
                  class={`mg-btn mg-btn--sm ${ruleScope === 'character' ? 'mg-btn--primary' : ''}`}
                  disabled={!characterKey}
                  title={characterKey ? `编辑角色「${characterName}」专属覆盖` : '当前未加载角色卡'}
                  onClick={() => setRuleScope('character')}
                >
                  当前角色覆盖{characterName ? ` · ${characterName}` : ''}
                </button>
              </div>
            </div>

            {ruleScope === 'character' && characterKey && !hasCharOverride && (
              <div class="mg-alert mg-alert--info">
                <div class="mg-row-between" style={{ flex: 1, flexWrap: 'wrap' }}>
                  <span>
                    角色「{characterName}」当前继承全局规则。您可以派生一份专属规则覆盖（例如针对特殊角色卡自定义标签）。
                  </span>
                  <button
                    type="button"
                    class="mg-btn mg-btn--sm mg-btn--primary"
                    onClick={() =>
                      controller.updateSettings((prev) => ({
                        ...prev,
                        characterRuleOverrides: {
                          ...prev.characterRuleOverrides,
                          [characterKey]: prev.tagRules.map((r) => ({ ...r })),
                        },
                      }))
                    }
                  >
                    从全局规则派生专属覆盖
                  </button>
                </div>
              </div>
            )}

            {ruleScope === 'character' && characterKey && hasCharOverride && (
              <div class="mg-row-between">
                <span class="mg-badge mg-badge--loop">
                  正在编辑角色「{characterName}」专属规则覆盖
                </span>
                <button
                  type="button"
                  class="mg-btn mg-btn--xs mg-btn--danger"
                  onClick={() =>
                    controller.updateSettings((prev) => {
                      const nextOverrides = { ...prev.characterRuleOverrides };
                      delete nextOverrides[characterKey];
                      return { ...prev, characterRuleOverrides: nextOverrides };
                    })
                  }
                >
                  移除角色覆盖（恢复继承全局）
                </button>
              </div>
            )}

            {/* Rules List */}
            <div class="mg-col" style={{ gap: '8px' }}>
              {scopedRules.map((rule, idx) => (
                <div key={rule.id} class="mg-rule-row">
                  <div class="mg-row" style={{ gap: '10px', flex: 1, minWidth: 0 }}>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={rule.enabled}
                      class={`mg-switch ${rule.enabled ? 'mg-switch--on' : ''}`}
                      onClick={() =>
                        updateScopedRules(
                          scopedRules.map((r) =>
                            r.id === rule.id ? { ...r, enabled: !r.enabled } : r,
                          ),
                        )
                      }
                    >
                      <span class="mg-switch-thumb" />
                    </button>

                    <div style={{ minWidth: 0, flex: 1 }}>
                      <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: '13px' }}>{rule.name}</strong>
                        {rule.builtIn ? (
                          <span class="mg-badge">内置</span>
                        ) : (
                          <span class="mg-badge mg-badge--loop">自定义保险</span>
                        )}
                        <span
                          class={`mg-badge ${
                            rule.action === 'drop_block'
                              ? 'mg-badge--event'
                              : rule.action === 'extract_channel'
                                ? 'mg-badge--tom'
                                : 'mg-badge--entity'
                          }`}
                        >
                          {TAG_ACTION_LABELS[rule.action]}
                          {rule.action === 'extract_channel' && rule.channelName
                            ? ` → ${rule.channelName}`
                            : ''}
                        </span>
                      </div>
                      <div class="mg-mono mg-hint" style={{ fontSize: '11.5px', marginTop: '2px' }}>
                        {rule.mode === 'tag_name'
                          ? `<${rule.tagName}>…</${rule.tagName}>（容错大小写/属性/未闭合）`
                          : `/${rule.pattern}/${rule.flags ?? 'gis'}${rule.replaceWith ? ` → "${rule.replaceWith}"` : ''}`}
                      </div>
                    </div>
                  </div>

                  <div class="mg-row" style={{ gap: '4px', flexShrink: 0 }}>
                    <button
                      type="button"
                      class="mg-icon-btn"
                      title="上移优先级"
                      disabled={idx === 0}
                      onClick={() => handleMoveRule(idx, -1)}
                    >
                      <ArrowUp size={13} />
                    </button>
                    <button
                      type="button"
                      class="mg-icon-btn"
                      title="下移优先级"
                      disabled={idx === scopedRules.length - 1}
                      onClick={() => handleMoveRule(idx, 1)}
                    >
                      <ArrowDown size={13} />
                    </button>
                    {!rule.builtIn && (
                      <button
                        type="button"
                        class="mg-icon-btn"
                        title="删除自定义规则"
                        style={{ color: 'var(--mg-danger)' }}
                        onClick={() =>
                          updateScopedRules(scopedRules.filter((r) => r.id !== rule.id))
                        }
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>

            {/* Quick Add Custom Insurance Rule Panel */}
            <div class="mg-card" style={{ padding: '16px 18px' }}>
              <div class="mg-row-between" style={{ marginBottom: '12px', flexWrap: 'wrap' }}>
                <span class="mg-serif" style={{ fontSize: '15px', fontWeight: 700 }}>
                  快捷添加自定义保险规则
                </span>
                <div class="mg-row" style={{ gap: '6px' }}>
                  <button
                    type="button"
                    class={`mg-chip ${addRuleTab === 'tag_name' ? 'mg-chip--active' : ''}`}
                    onClick={() => setAddRuleTab('tag_name')}
                  >
                    按标签名添加
                  </button>
                  <button
                    type="button"
                    class={`mg-chip ${addRuleTab === 'custom_regex' ? 'mg-chip--active' : ''}`}
                    onClick={() => setAddRuleTab('custom_regex')}
                  >
                    按自定义正则添加
                  </button>
                </div>
              </div>

              <div class="mg-form-grid">
                <div class="mg-field">
                  <label class="mg-label">规则名称（可选）</label>
                  <input
                    type="text"
                    class="mg-input"
                    placeholder="如：排除 OOC 旁白块"
                    value={newRuleName}
                    onInput={(e) => setNewRuleName((e.target as HTMLInputElement).value)}
                  />
                </div>

                <div class="mg-field">
                  <label class="mg-label">处理动作</label>
                  <select
                    class="mg-select"
                    value={newRuleAction}
                    onChange={(e) =>
                      setNewRuleAction((e.target as HTMLSelectElement).value as TagAction)
                    }
                  >
                    <option value="drop_block">整块排除（不进入正文抽取）</option>
                    <option value="unwrap_keep">去壳保留正文（仅剥离外层标签）</option>
                    <option value="extract_channel">分流至专用通道</option>
                  </select>
                </div>

                {addRuleTab === 'tag_name' ? (
                  <div class="mg-field">
                    <label class="mg-label">标签名（无需写尖括号）</label>
                    <input
                      type="text"
                      class="mg-input mg-mono"
                      placeholder="例如：ooc、inner_monologue、cot"
                      value={newTagName}
                      onInput={(e) => setNewTagName((e.target as HTMLInputElement).value)}
                    />
                  </div>
                ) : (
                  <>
                    <div class="mg-field mg-form-span-2">
                      <label class="mg-label">正则表达式源码</label>
                      <input
                        type="text"
                        class="mg-input mg-mono"
                        placeholder="例如：\\[OOC:[^\\]]*\\]"
                        value={newRegexPattern}
                        onInput={(e) => setNewRegexPattern((e.target as HTMLInputElement).value)}
                      />
                    </div>
                    <div class="mg-field">
                      <label class="mg-label">Flags</label>
                      <input
                        type="text"
                        class="mg-input mg-mono"
                        placeholder="gis"
                        value={newRegexFlags}
                        onInput={(e) => setNewRegexFlags((e.target as HTMLInputElement).value)}
                      />
                    </div>
                    <div class="mg-field">
                      <label class="mg-label">替换文本（默认留空）</label>
                      <input
                        type="text"
                        class="mg-input mg-mono"
                        placeholder="留空即移除"
                        value={newRegexReplace}
                        onInput={(e) => setNewRegexReplace((e.target as HTMLInputElement).value)}
                      />
                    </div>
                  </>
                )}

                {newRuleAction === 'extract_channel' && (
                  <div class="mg-field">
                    <label class="mg-label">分流通道名</label>
                    <input
                      type="text"
                      class="mg-input mg-mono"
                      placeholder="如：mvu / status / lore"
                      value={newChannelName}
                      onInput={(e) => setNewChannelName((e.target as HTMLInputElement).value)}
                    />
                  </div>
                )}
              </div>

              <div style={{ marginTop: '12px', display: 'flex', justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  class="mg-btn mg-btn--sm mg-btn--accent"
                  onClick={handleAddCustomRule}
                >
                  <Plus size={13} />
                  添加到当前规则集
                </button>
              </div>
            </div>

            {/* Live Cleaning Preview Sandbox */}
            <div class="mg-card" style={{ padding: '16px 18px' }}>
              <div class="mg-row-between" style={{ marginBottom: '10px', flexWrap: 'wrap' }}>
                <div class="mg-row" style={{ gap: '7px' }}>
                  <FlaskConical size={15} style={{ color: 'var(--mg-event)' }} />
                  <span class="mg-serif" style={{ fontSize: '15px', fontWeight: 700 }}>
                    实时清洗预览沙盒
                  </span>
                </div>

                {chronicle.length > 0 && (
                  <select
                    class="mg-select mg-sandbox-select"
                    style={{ width: 'auto', minWidth: '210px', padding: '5px 8px', fontSize: '12px' }}
                    value=""
                    onChange={(e) => {
                      const floorNum = Number((e.target as HTMLSelectElement).value);
                      const found = chronicle.find((c) => c.floorId === floorNum);
                      if (found) setSandboxRaw(found.rawText);
                    }}
                  >
                    <option value="">一键载入当前聊天楼层原文…</option>
                    {chronicle
                      .slice()
                      .reverse()
                      .map((c) => (
                        <option key={`${c.floorId}-${c.swipeId}`} value={c.floorId}>
                          #{c.floorId} {c.speaker}: {c.previewText.slice(0, 24)}
                        </option>
                      ))}
                  </select>
                )}
              </div>

              <div class="mg-field" style={{ marginBottom: '12px' }}>
                <label class="mg-label">待清洗原始文本（可手贴测试，绝不影响原聊天）</label>
                <textarea
                  class="mg-textarea mg-mono"
                  rows={4}
                  style={{ fontSize: '12px' }}
                  value={sandboxRaw}
                  onInput={(e) => setSandboxRaw((e.target as HTMLTextAreaElement).value)}
                />
              </div>

              {sandboxResult.warnings.length > 0 && (
                <div class="mg-alert mg-alert--warning" style={{ marginBottom: '12px' }}>
                  <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                  <div>
                    {sandboxResult.warnings.map((w, i) => (
                      <div key={i}>{w}</div>
                    ))}
                  </div>
                </div>
              )}

              {/* Mobile Segmented Switcher for Sandbox Preview (<= 768px) */}
              <div
                class="mg-mobile-segmented"
                role="tablist"
                aria-label="清洗结果切换"
                style={{ marginBottom: '10px' }}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={sandboxTab === 'prose'}
                  class={`mg-mobile-seg-btn ${sandboxTab === 'prose' ? 'mg-mobile-seg-btn--active' : ''}`}
                  onClick={() => setSandboxTab('prose')}
                >
                  纯净正文 ({sandboxResult.cleanedProse.length}字)
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={sandboxTab === 'removed'}
                  class={`mg-mobile-seg-btn ${sandboxTab === 'removed' ? 'mg-mobile-seg-btn--active' : ''}`}
                  onClick={() => setSandboxTab('removed')}
                >
                  分流与排除块 ({sandboxResult.removedSegments.length})
                </button>
              </div>

              <div class={`mg-sandbox-grid mg-sandbox-grid--mobile-${sandboxTab}`}>
                <div class="mg-panel mg-sandbox-panel--prose">
                  <div class="mg-panel-header">
                    <span class="mg-panel-title" style={{ fontSize: '13px' }}>
                      送入抽取的纯净正文
                    </span>
                    <span class="mg-hint mg-mono">{sandboxResult.cleanedProse.length} 字</span>
                  </div>
                  <div
                    class="mg-panel-body mg-serif"
                    style={{
                      whiteSpace: 'pre-wrap',
                      fontSize: '13px',
                      minHeight: '110px',
                      maxHeight: '220px',
                    }}
                  >
                    {sandboxResult.cleanedProse || '（清洗后正文为空）'}
                  </div>
                </div>

                <div class="mg-panel mg-sandbox-panel--removed">
                  <div class="mg-panel-header">
                    <span class="mg-panel-title" style={{ fontSize: '13px' }}>
                      被排除 / 分流的标签块
                    </span>
                    <span class="mg-hint mg-mono">
                      命中 {sandboxResult.removedSegments.length} 处
                    </span>
                  </div>
                  <div
                    class="mg-panel-body"
                    style={{ minHeight: '110px', maxHeight: '220px', gap: '8px' }}
                  >
                    {sandboxResult.removedSegments.length === 0 ? (
                      <span class="mg-hint">未命中任何规则</span>
                    ) : (
                      sandboxResult.removedSegments.map((seg, i) => (
                        <div
                          key={i}
                          class="mg-card"
                          style={{ padding: '8px 10px', fontSize: '12px' }}
                        >
                          <div class="mg-row" style={{ gap: '6px', marginBottom: '4px', flexWrap: 'wrap' }}>
                            <strong>{seg.ruleName}</strong>
                            <span
                              class={`mg-badge ${
                                seg.action === 'extract_channel'
                                  ? 'mg-badge--tom'
                                  : seg.action === 'drop_block'
                                    ? 'mg-badge--event'
                                    : 'mg-badge--entity'
                              }`}
                            >
                              {TAG_ACTION_LABELS[seg.action]}
                              {seg.channelName ? ` · ${seg.channelName}` : ''}
                            </span>
                          </div>
                          <div
                            class="mg-mono mg-hint"
                            style={{
                              whiteSpace: 'pre-wrap',
                              wordBreak: 'break-all',
                              fontSize: '11px',
                            }}
                          >
                            {seg.raw.slice(0, 220)}
                            {seg.raw.length > 220 ? '…' : ''}
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </div>
            </div>
          </>
        )}

        {/* ============================================================
            SECTION 4: 截断、预算、触发与快捷入口
           ============================================================ */}
        {section === 'truncation' && (
          <>
            {/* Truncation Control Card */}
            <div class="mg-card" style={{ padding: '18px 20px' }}>
              <div class="mg-row-between" style={{ marginBottom: '12px', flexWrap: 'wrap' }}>
                <div>
                  <h2 class="mg-section-heading">远楼层截断控制器</h2>
                  <p class="mg-hint" style={{ margin: 0 }}>
                    绝不删除原聊天记录；召回引擎精准避开活跃发送窗，只从已截断楼层补齐远期高保真记忆。
                  </p>
                </div>
                <button
                  type="button"
                  class="mg-btn mg-btn--sm"
                  disabled={syncingRegex}
                  onClick={async () => {
                    setSyncingRegex(true);
                    try {
                      await controller.syncTruncationRegexNow();
                    } finally {
                      setSyncingRegex(false);
                    }
                  }}
                >
                  <Scissors size={13} />
                  {syncingRegex ? '同步中…' : '一键同步受管正则'}
                </button>
              </div>

              <div class="mg-mode-cards" style={{ marginBottom: '16px' }}>
                {(
                  [
                    {
                      mode: 'regex' as TruncationMode,
                      title: '受管隐藏不发送正则（默认推荐）',
                      desc: '作用于用户输入与AI输出，minDepth=X，仅格式提示词开启、仅格式显示关闭，/.*/s 替换为空。',
                    },
                    {
                      mode: 'interceptor' as TruncationMode,
                      title: '非破坏性 Interceptor 裁剪',
                      desc: '发送前在内存副本直接切片保留最近 X 楼，不留空消息占位，不改动磁盘聊天。',
                    },
                    {
                      mode: 'disabled' as TruncationMode,
                      title: '禁用插件截断',
                      desc: '自动停用受管正则；若你手动 /hide 楼层，MemoGraph 仍会自动识别并召回。',
                    },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.mode}
                    type="button"
                    class={`mg-mode-card ${
                      settings.truncation.mode === item.mode ? 'mg-mode-card--active' : ''
                    }`}
                    onClick={() =>
                      controller.updateSettings((prev) => ({
                        ...prev,
                        truncation: { ...prev.truncation, mode: item.mode },
                      }))
                    }
                  >
                    <strong style={{ fontSize: '13px' }}>{item.title}</strong>
                    <span class="mg-hint">{item.desc}</span>
                  </button>
                ))}
              </div>

              <div class="mg-form-grid">
                <div class="mg-field mg-form-span-2">
                  <label class="mg-label">
                    <span>截断深度 X（保留最近几楼作为活跃发送窗）</span>
                    <span class="mg-mono" style={{ fontWeight: 700 }}>
                      最近 {settings.truncation.keepRecentFloors} 楼
                    </span>
                  </label>
                  <div class="mg-row">
                    <input
                      type="range"
                      class="mg-range"
                      min={2}
                      max={40}
                      step={1}
                      value={settings.truncation.keepRecentFloors}
                      onInput={(e) =>
                        controller.updateSettings((prev) => ({
                          ...prev,
                          truncation: {
                            ...prev.truncation,
                            keepRecentFloors: Number((e.target as HTMLInputElement).value),
                          },
                        }))
                      }
                    />
                    <input
                      type="number"
                      class="mg-input mg-mono"
                      style={{ width: '78px' }}
                      min={1}
                      max={200}
                      value={settings.truncation.keepRecentFloors}
                      onInput={(e) =>
                        controller.updateSettings((prev) => ({
                          ...prev,
                          truncation: {
                            ...prev.truncation,
                            keepRecentFloors: Math.max(
                              1,
                              Number((e.target as HTMLInputElement).value) || 8,
                            ),
                          },
                        }))
                      }
                    />
                  </div>
                </div>

                <div class="mg-row-between">
                  <div>
                    <div class="mg-label">始终保留第 0 楼开场白</div>
                    <div class="mg-hint">自动动态放过第 0 楼，防止角色卡开场设定丢失</div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={settings.truncation.alwaysKeepFloor0}
                    class={`mg-switch ${settings.truncation.alwaysKeepFloor0 ? 'mg-switch--on' : ''}`}
                    onClick={() =>
                      controller.updateSettings((prev) => ({
                        ...prev,
                        truncation: {
                          ...prev.truncation,
                          alwaysKeepFloor0: !prev.truncation.alwaysKeepFloor0,
                        },
                      }))
                    }
                  >
                    <span class="mg-switch-thumb" />
                  </button>
                </div>

                <div class="mg-row-between">
                  <div>
                    <div class="mg-label">第 0 楼纳入图谱初始化</div>
                    <div class="mg-hint">抽取第 0 楼作为初始人物与背景设定节点</div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={settings.truncation.includeFloor0InGraph}
                    class={`mg-switch ${
                      settings.truncation.includeFloor0InGraph ? 'mg-switch--on' : ''
                    }`}
                    onClick={() =>
                      controller.updateSettings((prev) => ({
                        ...prev,
                        truncation: {
                          ...prev.truncation,
                          includeFloor0InGraph: !prev.truncation.includeFloor0InGraph,
                        },
                      }))
                    }
                  >
                    <span class="mg-switch-thumb" />
                  </button>
                </div>
              </div>
            </div>

            {/* Token Budget & Injection Card */}
            <div class="mg-card" style={{ padding: '18px 20px' }}>
              <h2 class="mg-section-heading">Token 预算分桶与 Prompt 注入</h2>
              <p class="mg-hint" style={{ margin: '0 0 14px' }}>
                任一通道未用完的预算将自动按「多跳图谱 → 连续桥 → 原句锚点」回收利用，严格不超总预算。
              </p>

              <div class="mg-form-grid">
                <div class="mg-field mg-form-span-2">
                  <label class="mg-label">
                    <span>上下文记忆总预算（Tokens）</span>
                    <span class="mg-mono" style={{ fontWeight: 700 }}>
                      {settings.budget.totalTokens} tokens
                    </span>
                  </label>
                  <div class="mg-row">
                    <input
                      type="range"
                      class="mg-range"
                      min={600}
                      max={12000}
                      step={200}
                      value={settings.budget.totalTokens}
                      onInput={(e) =>
                        controller.updateSettings((prev) => ({
                          ...prev,
                          budget: {
                            ...prev.budget,
                            totalTokens: Number((e.target as HTMLInputElement).value),
                          },
                        }))
                      }
                    />
                    <input
                      type="number"
                      class="mg-input mg-mono"
                      style={{ width: '92px' }}
                      min={300}
                      max={32000}
                      step={100}
                      value={settings.budget.totalTokens}
                      onInput={(e) =>
                        controller.updateSettings((prev) => ({
                          ...prev,
                          budget: {
                            ...prev.budget,
                            totalTokens: Math.max(
                              300,
                              Number((e.target as HTMLInputElement).value) || 3200,
                            ),
                          },
                        }))
                      }
                    />
                  </div>
                </div>

                {/* Three-Channel Ratios */}
                <div class="mg-field">
                  <label class="mg-label">
                    <span>截断连续桥占比</span>
                    <span class="mg-mono">
                      {Math.round(settings.budget.bridgeRatio * 100)}% (≈
                      {Math.round(settings.budget.totalTokens * settings.budget.bridgeRatio)}t)
                    </span>
                  </label>
                  <input
                    type="range"
                    class="mg-range"
                    min={0.1}
                    max={0.7}
                    step={0.05}
                    value={settings.budget.bridgeRatio}
                    onInput={(e) =>
                      controller.updateSettings((prev) => ({
                        ...prev,
                        budget: {
                          ...prev.budget,
                          bridgeRatio: Number((e.target as HTMLInputElement).value),
                        },
                      }))
                    }
                  />
                </div>

                <div class="mg-field">
                  <label class="mg-label">
                    <span>远期多跳图谱占比</span>
                    <span class="mg-mono">
                      {Math.round(settings.budget.graphRatio * 100)}% (≈
                      {Math.round(settings.budget.totalTokens * settings.budget.graphRatio)}t)
                    </span>
                  </label>
                  <input
                    type="range"
                    class="mg-range"
                    min={0.1}
                    max={0.75}
                    step={0.05}
                    value={settings.budget.graphRatio}
                    onInput={(e) =>
                      controller.updateSettings((prev) => ({
                        ...prev,
                        budget: {
                          ...prev.budget,
                          graphRatio: Number((e.target as HTMLInputElement).value),
                        },
                      }))
                    }
                  />
                </div>

                <div class="mg-field">
                  <label class="mg-label">
                    <span>关键原句锚点占比</span>
                    <span class="mg-mono">
                      {Math.round(settings.budget.quoteRatio * 100)}% (≈
                      {Math.round(settings.budget.totalTokens * settings.budget.quoteRatio)}t)
                    </span>
                  </label>
                  <input
                    type="range"
                    class="mg-range"
                    min={0.05}
                    max={0.5}
                    step={0.05}
                    value={settings.budget.quoteRatio}
                    onInput={(e) =>
                      controller.updateSettings((prev) => ({
                        ...prev,
                        budget: {
                          ...prev.budget,
                          quoteRatio: Number((e.target as HTMLInputElement).value),
                        },
                      }))
                    }
                  />
                </div>

                <div class="mg-field">
                  <label class="mg-label">连续桥最大回溯楼层数</label>
                  <input
                    type="number"
                    min={1}
                    max={50}
                    class="mg-input mg-mono"
                    value={settings.budget.bridgeMaxFloors}
                    onInput={(e) =>
                      controller.updateSettings((prev) => ({
                        ...prev,
                        budget: {
                          ...prev.budget,
                          bridgeMaxFloors: Math.max(
                            1,
                            Number((e.target as HTMLInputElement).value) || 10,
                          ),
                        },
                      }))
                    }
                  />
                </div>

                <div class="mg-field">
                  <label class="mg-label">Prompt 注入位置</label>
                  <select
                    class="mg-select"
                    value={settings.budget.injectPosition}
                    onChange={(e) =>
                      controller.updateSettings((prev) => ({
                        ...prev,
                        budget: {
                          ...prev.budget,
                          injectPosition: (e.target as HTMLSelectElement)
                            .value as MemoGraphSettings['budget']['injectPosition'],
                        },
                      }))
                    }
                  >
                    <option value="in_chat">In-Chat 指定深度注入</option>
                    <option value="before_prompt">主提示词之前（Before Prompt）</option>
                    <option value="after_prompt">主提示词之后（After Prompt）</option>
                  </select>
                </div>

                <div class="mg-field">
                  <label class="mg-label">注入深度 / 角色</label>
                  <div class="mg-row">
                    <input
                      type="number"
                      min={0}
                      max={20}
                      class="mg-input mg-mono"
                      style={{ width: '80px' }}
                      disabled={settings.budget.injectPosition !== 'in_chat'}
                      value={settings.budget.injectDepth}
                      onInput={(e) =>
                        controller.updateSettings((prev) => ({
                          ...prev,
                          budget: {
                            ...prev.budget,
                            injectDepth: Math.max(
                              0,
                              Number((e.target as HTMLInputElement).value) || 0,
                            ),
                          },
                        }))
                      }
                    />
                    <select
                      class="mg-select"
                      value={settings.budget.injectRole}
                      onChange={(e) =>
                        controller.updateSettings((prev) => ({
                          ...prev,
                          budget: {
                            ...prev.budget,
                            injectRole: (e.target as HTMLSelectElement)
                              .value as MemoGraphSettings['budget']['injectRole'],
                          },
                        }))
                      }
                    >
                      <option value="system">System</option>
                      <option value="user">User</option>
                      <option value="assistant">Assistant</option>
                    </select>
                  </div>
                </div>
              </div>
            </div>

            {/* Trigger & MVU Strategy & Backup */}
            <div class="mg-card" style={{ padding: '18px 20px' }}>
              <h2 class="mg-section-heading">抽取触发策略与备份</h2>
              <div class="mg-form-grid" style={{ marginTop: '12px' }}>
                <div class="mg-field">
                  <label class="mg-label">触发模式</label>
                  <select
                    class="mg-select"
                    value={settings.trigger.mode}
                    onChange={(e) =>
                      controller.updateSettings((prev) => ({
                        ...prev,
                        trigger: {
                          ...prev.trigger,
                          mode: (e.target as HTMLSelectElement).value as TriggerMode,
                        },
                      }))
                    }
                  >
                    <option value="manual_qr">脚本按钮手动异步抽取（默认零干扰）</option>
                    <option value="auto_async">AI 回复后自动异步抽取 + MVU 变更检测</option>
                  </select>
                </div>

                <div class="mg-field">
                  <label class="mg-label">MVU 重试/补变量后的动作</label>
                  <select
                    class="mg-select"
                    value={settings.trigger.mvuChangeAction}
                    onChange={(e) =>
                      controller.updateSettings((prev) => ({
                        ...prev,
                        trigger: {
                          ...prev.trigger,
                          mvuChangeAction: (e.target as HTMLSelectElement).value as
                            | 'mark_stale'
                            | 'debounce_auto',
                        },
                      }))
                    }
                  >
                    <option value="mark_stale">仅标黄提示待同步（推荐，省 Token）</option>
                    <option value="debounce_auto">防抖等待后自动重抽</option>
                  </select>
                </div>

                <div class="mg-field">
                  <label class="mg-label">MVU 防抖秒数（s）</label>
                  <input
                    type="number"
                    min={2}
                    max={60}
                    class="mg-input mg-mono"
                    value={settings.trigger.mvuDebounceSec}
                    onInput={(e) =>
                      controller.updateSettings((prev) => ({
                        ...prev,
                        trigger: {
                          ...prev.trigger,
                          mvuDebounceSec: Math.max(
                            2,
                            Number((e.target as HTMLInputElement).value) || 8,
                          ),
                        },
                      }))
                    }
                  />
                </div>

                <div class="mg-row-between">
                  <div>
                    <div class="mg-label">自动等待 MVU 写入完成</div>
                    <div class="mg-hint">自动模式抽取前最多等待 {settings.trigger.mvuWaitTimeoutMs}ms</div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={settings.trigger.autoWaitMvu}
                    class={`mg-switch ${settings.trigger.autoWaitMvu ? 'mg-switch--on' : ''}`}
                    onClick={() =>
                      controller.updateSettings((prev) => ({
                        ...prev,
                        trigger: {
                          ...prev.trigger,
                          autoWaitMvu: !prev.trigger.autoWaitMvu,
                        },
                      }))
                    }
                  >
                    <span class="mg-switch-thumb" />
                  </button>
                </div>
              </div>

              <hr class="mg-divider" style={{ margin: '16px 0' }} />

              <div class="mg-col" style={{ gap: '12px' }}>
                <div class="mg-row-between">
                  <div>
                    <div class="mg-label">导出包含向量（完整备份）</div>
                    <div class="mg-hint">
                      默认关闭，导出不含向量的轻量备份（体积小、长对话导出更快；导入后可正常关键词召回，开启向量后可按需补算）。开启则导出含向量的完整备份。
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={exportIncludeEmbeddings}
                    class={`mg-switch ${exportIncludeEmbeddings ? 'mg-switch--on' : ''}`}
                    onClick={() => setExportIncludeEmbeddings((prev) => !prev)}
                  >
                    <span class="mg-switch-thumb" />
                  </button>
                </div>

                <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
                  <button type="button" class="mg-btn" onClick={handleExportJson}>
                    <Download size={14} />
                    {exportIncludeEmbeddings
                      ? '导出完整记忆 JSON（含向量）'
                      : '导出轻量记忆 JSON'}
                  </button>
                  <button
                    type="button"
                    class="mg-btn"
                    onClick={() => importInputRef.current?.click()}
                  >
                    <Upload size={14} />
                    导入备份 JSON
                  </button>
                  <input
                    ref={importInputRef}
                    type="file"
                    accept="application/json,.json"
                    style={{ display: 'none' }}
                    onChange={handleImportFile}
                  />
                </div>

                <hr class="mg-divider" style={{ margin: '4px 0' }} />

                <div class="mg-col" style={{ gap: '8px' }}>
                  <div>
                    <div class="mg-label">新季存档继承包</div>
                    <div class="mg-hint">
                      适合超长对话开启新聊天续写：汇总章节弧、核心角色当前活跃状态、认知差与未回收伏笔
                    </div>
                  </div>

                  <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      class="mg-btn"
                      disabled={exportingHandover !== null}
                      onClick={() => handleExportSeasonHandover('markdown')}
                    >
                      {exportingHandover === 'markdown' ? (
                        <Loader2 size={14} class="mg-spin" />
                      ) : (
                        <BookOpen size={14} />
                      )}
                      导出新季总览 (Markdown)
                    </button>
                    <button
                      type="button"
                      class="mg-btn"
                      disabled={exportingHandover !== null}
                      onClick={() => handleExportSeasonHandover('world_info')}
                    >
                      {exportingHandover === 'world_info' ? (
                        <Loader2 size={14} class="mg-spin" />
                      ) : (
                        <FileCode2 size={14} />
                      )}
                      导出世界书 (World Info JSON)
                    </button>
                  </div>

                  {handoverFeedback && (
                    <div
                      class="mg-hint"
                      style={{
                        color:
                          handoverFeedback.level === 'error'
                            ? 'var(--mg-danger)'
                            : 'var(--mg-success)',
                      }}
                    >
                      {handoverFeedback.text}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Layered Compaction & Hot/Cold Governance Card */}
            <div class="mg-card" style={{ padding: '18px 20px' }}>
              <h2 class="mg-section-heading">分层压缩与冷热治理</h2>
              <p class="mg-hint" style={{ margin: '0 0 14px' }}>
                通过只增不毁的章节弧索引与切片向量冷热淘汰，平衡超长对话的宏观记忆检索与本地存储占用。
              </p>

              <div class="mg-form-grid">
                <div class="mg-row-between mg-form-span-2">
                  <div>
                    <div class="mg-label">自动生成章节弧汇总</div>
                    <div class="mg-hint">
                      开启后每累积满指定已抽取楼层自动在后台生成章节弧索引，不删除任何原始事件
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={settings.compaction.autoChapterEnabled}
                    class={`mg-switch ${
                      settings.compaction.autoChapterEnabled ? 'mg-switch--on' : ''
                    }`}
                    onClick={() =>
                      controller.updateSettings((prev) => ({
                        ...prev,
                        compaction: {
                          ...prev.compaction,
                          autoChapterEnabled: !prev.compaction.autoChapterEnabled,
                        },
                      }))
                    }
                  >
                    <span class="mg-switch-thumb" />
                  </button>
                </div>

                <div class="mg-field">
                  <label class="mg-label" for="mg-auto-chapter-interval">
                    <span>每满多少楼自动生成</span>
                    <span class="mg-hint mg-mono">5..500</span>
                  </label>
                  <input
                    id="mg-auto-chapter-interval"
                    type="number"
                    min={5}
                    max={500}
                    step={1}
                    class="mg-input mg-mono"
                    value={autoChapterIntervalInput}
                    onInput={(e) => {
                      const raw = (e.target as HTMLInputElement).value;
                      setAutoChapterIntervalInput(raw);
                      const trimmed = raw.trim();
                      if (trimmed === '') return;
                      const parsed = Number(trimmed);
                      if (Number.isInteger(parsed) && parsed >= 5 && parsed <= 500) {
                        void controller.updateSettings((prev) => ({
                          ...prev,
                          compaction: {
                            ...prev.compaction,
                            autoChapterInterval: parsed,
                          },
                        }));
                      }
                    }}
                    onBlur={() => {
                      const parsed = Number(autoChapterIntervalInput.trim());
                      const clamped = Number.isFinite(parsed)
                        ? Math.min(500, Math.max(5, Math.round(parsed)))
                        : 40;
                      setAutoChapterIntervalInput(String(clamped));
                      if (clamped !== settings.compaction.autoChapterInterval) {
                        void controller.updateSettings((prev) => ({
                          ...prev,
                          compaction: {
                            ...prev.compaction,
                            autoChapterInterval: clamped,
                          },
                        }));
                      }
                    }}
                  />
                </div>

                <div class="mg-field">
                  <label class="mg-label" for="mg-span-vector-keep">
                    <span>原文切片向量保留窗口（楼）</span>
                    <span class="mg-hint mg-mono">0..5000</span>
                  </label>
                  <input
                    id="mg-span-vector-keep"
                    type="number"
                    min={0}
                    max={5000}
                    step={1}
                    class="mg-input mg-mono"
                    value={spanVectorKeepInput}
                    onInput={(e) => {
                      const raw = (e.target as HTMLInputElement).value;
                      setSpanVectorKeepInput(raw);
                      const trimmed = raw.trim();
                      if (trimmed === '') return;
                      const parsed = Number(trimmed);
                      if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 5000) {
                        void controller.updateSettings((prev) => ({
                          ...prev,
                          compaction: {
                            ...prev.compaction,
                            spanVectorKeepRecentFloors: parsed,
                          },
                        }));
                      }
                    }}
                    onBlur={() => {
                      const parsed = Number(spanVectorKeepInput.trim());
                      const clamped = Number.isFinite(parsed)
                        ? Math.min(5000, Math.max(0, Math.round(parsed)))
                        : 100;
                      setSpanVectorKeepInput(String(clamped));
                      if (clamped !== settings.compaction.spanVectorKeepRecentFloors) {
                        void controller.updateSettings((prev) => ({
                          ...prev,
                          compaction: {
                            ...prev.compaction,
                            spanVectorKeepRecentFloors: clamped,
                          },
                        }));
                      }
                    }}
                  />
                  <div class="mg-hint">
                    仅保留最近 K 楼的原文切片向量，更早楼层保留实体/事件向量与完整原文文本；设 0 表示全部保留
                  </div>
                </div>
              </div>

              <hr class="mg-divider" style={{ margin: '14px 0' }} />

              <div class="mg-row" style={{ gap: '10px', flexWrap: 'wrap' }}>
                <button
                  type="button"
                  class="mg-btn"
                  disabled={pruningSpanVectors}
                  onClick={handlePruneSpanVectors}
                >
                  {pruningSpanVectors ? (
                    <Loader2 size={14} class="mg-spin" />
                  ) : (
                    <Trash2 size={14} />
                  )}
                  {pruningSpanVectors ? '释放中…' : '一键释放旧切片向量'}
                </button>
                {pruneFeedback && (
                  <span
                    class="mg-hint"
                    style={{
                      color:
                        pruneFeedback.level === 'error'
                          ? 'var(--mg-danger)'
                          : pruneFeedback.level === 'success'
                            ? 'var(--mg-success)'
                            : 'var(--mg-ink-muted)',
                    }}
                  >
                    {pruneFeedback.text}
                  </span>
                )}
              </div>
            </div>

            {/* Entity Deduplication Governance Card */}
            <div class="mg-card" style={{ padding: '18px 20px' }}>
              <div class="mg-row-between" style={{ flexWrap: 'wrap', gap: '10px', marginBottom: '6px' }}>
                <div>
                  <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
                    <h2 class="mg-section-heading" style={{ margin: 0 }}>
                      实体去重治理
                    </h2>
                    {dedupeScanned && (
                      <span
                        class={`mg-badge mg-mono ${
                          dedupeSuggestions.length > 0 ? 'mg-badge--warning' : 'mg-badge--success'
                        }`}
                      >
                        {dedupeSuggestions.length > 0
                          ? `发现 ${dedupeSuggestions.length} 组`
                          : '0 组重复'}
                      </span>
                    )}
                  </div>
                  <p class="mg-hint" style={{ margin: '4px 0 0' }}>
                    按名称、别名重合度与语义向量扫描疑似分裂实体，支持一键合并归并到高频主实体。
                  </p>
                </div>

                <button
                  type="button"
                  class="mg-btn mg-btn--primary"
                  disabled={scanningDedupe || mergingPairKey !== null || !projectedGraph}
                  onClick={handleScanDuplicates}
                >
                  {scanningDedupe ? (
                    <Loader2 size={14} class="mg-spin" />
                  ) : (
                    <Search size={14} />
                  )}
                  {scanningDedupe ? '扫描中…' : '扫描疑似重复实体'}
                </button>
              </div>

              {dedupeFeedback && (
                <div
                  class={`mg-alert ${
                    dedupeFeedback.level === 'error'
                      ? 'mg-alert--danger'
                      : dedupeFeedback.level === 'success'
                        ? 'mg-alert--success'
                        : 'mg-alert--info'
                  }`}
                  style={{ padding: '8px 11px', fontSize: '12px', marginTop: '10px' }}
                >
                  <span>{dedupeFeedback.text}</span>
                </div>
              )}

              {!projectedGraph ? (
                <div class="mg-hint" style={{ marginTop: '10px' }}>
                  当前对话图谱尚未加载，打开对话并抽取楼层后可扫描疑似重复实体。
                </div>
              ) : dedupeScanned && dedupeSuggestions.length === 0 && !dedupeFeedback ? (
                <div
                  class="mg-alert mg-alert--info"
                  style={{ padding: '8px 11px', fontSize: '12px', marginTop: '10px' }}
                >
                  <span>未发现疑似重复实体</span>
                </div>
              ) : dedupeSuggestions.length > 0 ? (
                <div class="mg-dedupe-list" style={{ marginTop: '12px' }}>
                  {dedupeSuggestions.map((s) => {
                    const pairKey = `${s.sourceId}::${s.targetId}`;
                    const source = projectedGraph.entities.get(s.sourceId);
                    const target = projectedGraph.entities.get(s.targetId);
                    const isMerging = mergingPairKey === pairKey;
                    const formatFloorSpan = (first?: number, last?: number) => {
                      if (first === undefined || last === undefined) return '楼层未知';
                      return first === last ? `f${first}` : `f${first}~f${last}`;
                    };

                    return (
                      <div key={pairKey} class="mg-dedupe-item">
                        <div class="mg-dedupe-meta">
                          <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                            <span class="mg-badge mg-badge--loop mg-mono">
                              相似度 {Math.round(s.score * 100)}%
                            </span>
                            <span class="mg-badge mg-badge--entity">{s.reason}</span>
                          </div>

                          <button
                            type="button"
                            class="mg-btn mg-btn--xs mg-btn--accent"
                            disabled={scanningDedupe || mergingPairKey !== null}
                            onClick={() => handleMergeSuggestion(s)}
                          >
                            {isMerging ? (
                              <Loader2 size={12} class="mg-spin" />
                            ) : (
                              <GitMerge size={12} />
                            )}
                            {isMerging ? '合并中…' : '一键合并'}
                          </button>
                        </div>

                        <div class="mg-dedupe-pair">
                          <div class="mg-dedupe-entity">
                            <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                              <strong class="mg-serif" style={{ fontSize: '13.5px' }}>
                                {source?.name ?? s.sourceId}
                              </strong>
                              <span class="mg-badge">
                                {ENTITY_KIND_LABELS[source?.kind ?? s.kind]}
                              </span>
                              <span class="mg-badge mg-mono">
                                {formatFloorSpan(source?.firstFloor, source?.lastFloor)}
                              </span>
                            </div>
                            {source?.aliases && source.aliases.length > 0 && (
                              <div class="mg-dedupe-aliases" title={source.aliases.join('、')}>
                                别名：{source.aliases.join('、')}
                              </div>
                            )}
                            <p class="mg-dedupe-summary">
                              {source?.summary?.trim() || '暂无实体摘要'}
                            </p>
                          </div>

                          <div class="mg-dedupe-arrow" aria-hidden="true">
                            <ArrowRight size={15} />
                            <span>合并入</span>
                          </div>

                          <div class="mg-dedupe-entity mg-dedupe-entity--target">
                            <div class="mg-row" style={{ gap: '6px', flexWrap: 'wrap' }}>
                              <strong class="mg-serif" style={{ fontSize: '13.5px' }}>
                                {target?.name ?? s.targetId}
                              </strong>
                              <span class="mg-badge mg-badge--entity">
                                {ENTITY_KIND_LABELS[target?.kind ?? s.kind]}
                              </span>
                              <span class="mg-badge mg-mono">
                                {formatFloorSpan(target?.firstFloor, target?.lastFloor)}
                              </span>
                            </div>
                            {target?.aliases && target.aliases.length > 0 && (
                              <div class="mg-dedupe-aliases" title={target.aliases.join('、')}>
                                别名：{target.aliases.join('、')}
                              </div>
                            )}
                            <p class="mg-dedupe-summary">
                              {target?.summary?.trim() || '暂无实体摘要'}
                            </p>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : null}
            </div>

            {/* Gemini Host Plugin Compatibility Card (Luke V10 / Twintails v5.2.15) */}
            <div class="mg-card" style={{ padding: '18px 20px' }}>
              <h2 class="mg-section-heading">Gemini 插件兼容（卢克之光 / 双马尾）</h2>
              <p class="mg-hint" style={{ margin: '0 0 14px' }}>
                针对高频同开的 Gemini 酒馆助手插件提供旁路、清洗与护栏兼容，不影响原聊天记录与已有存档。
              </p>

              <div class="mg-form-grid">
                <div class="mg-col mg-form-span-2" style={{ gap: '8px' }}>
                  <div class="mg-row-between">
                    <div>
                      <div class="mg-row" style={{ gap: '8px', flexWrap: 'wrap' }}>
                        <div class="mg-label">副 API / Embedding 免误劫持直连</div>
                        <span class={`mg-badge ${twintailDetected ? 'mg-badge--success' : ''}`}>
                          {twintailDetected ? '已检测到双马尾插件' : '未检测到双马尾插件'}
                        </span>
                      </div>
                      <div class="mg-hint">
                        开启后自动附加卢克之光旁路符号并绕过双马尾 <code class="mg-mono">window.fetch</code> 拦截，防 JSON 抽取被误加破甲/工具；若想让双马尾代理副模型可关闭。
                      </div>
                    </div>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={settings.compatibility.bypassHostFetchHooks}
                      class={`mg-switch ${
                        settings.compatibility.bypassHostFetchHooks ? 'mg-switch--on' : ''
                      }`}
                      onClick={() =>
                        controller.updateSettings((prev) => ({
                          ...prev,
                          compatibility: {
                            ...prev.compatibility,
                            bypassHostFetchHooks: !prev.compatibility.bypassHostFetchHooks,
                          },
                        }))
                      }
                    >
                      <span class="mg-switch-thumb" />
                    </button>
                  </div>

                  <div
                    class={`mg-alert ${
                      settings.compatibility.bypassHostFetchHooks
                        ? twintailDetected
                          ? 'mg-alert--warning'
                          : 'mg-alert--info'
                        : twintailDetected
                          ? 'mg-alert--success'
                          : 'mg-alert--info'
                    }`}
                    style={{ padding: '8px 11px', fontSize: '12px' }}
                  >
                    {settings.compatibility.bypassHostFetchHooks ? (
                      <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                    ) : (
                      <CheckCircle2 size={14} style={{ flexShrink: 0, marginTop: '2px' }} />
                    )}
                    <span>
                      {settings.compatibility.bypassHostFetchHooks
                        ? '当前已绕过双马尾/卢克之光拦截；如需在记录记忆时吃到双马尾对 Gemini 的特调，请关闭此开关。'
                        : '当前经宿主 fetch 发出：记录记忆时可吃到双马尾对 Gemini 的插件特调。'}
                    </span>
                  </div>
                </div>

                <div class="mg-row-between mg-form-span-2">
                  <div>
                    <div class="mg-label">清洗零宽与盲文排版符</div>
                    <div class="mg-hint">
                      仅在清洗副本中剥离 <code class="mg-mono">U+2800</code> 盲文空格与零宽字符，防止延迟清洗引发指纹失配或实体分裂。
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={settings.compatibility.stripInvisibleChars}
                    class={`mg-switch ${
                      settings.compatibility.stripInvisibleChars ? 'mg-switch--on' : ''
                    }`}
                    onClick={() =>
                      controller.updateSettings((prev) => ({
                        ...prev,
                        compatibility: {
                          ...prev.compatibility,
                          stripInvisibleChars: !prev.compatibility.stripInvisibleChars,
                        },
                      }))
                    }
                  >
                    <span class="mg-switch-thumb" />
                  </button>
                </div>

                <div class="mg-field mg-form-span-2">
                  <label class="mg-label">
                    <span>自动抽取沉降延迟 (ms)</span>
                    <span class="mg-mono" style={{ fontWeight: 700 }}>
                      {settings.compatibility.settleDelayMs} ms
                    </span>
                  </label>
                  <div class="mg-row">
                    <input
                      type="range"
                      class="mg-range"
                      min={0}
                      max={3000}
                      step={50}
                      value={settings.compatibility.settleDelayMs}
                      onInput={(e) => {
                        const raw = Number((e.target as HTMLInputElement).value);
                        const clamped = Number.isFinite(raw)
                          ? Math.min(3000, Math.max(0, Math.round(raw)))
                          : 350;
                        controller.updateSettings((prev) => ({
                          ...prev,
                          compatibility: {
                            ...prev.compatibility,
                            settleDelayMs: clamped,
                          },
                        }));
                      }}
                    />
                    <input
                      type="number"
                      class="mg-input mg-mono"
                      style={{ width: '92px' }}
                      min={0}
                      max={3000}
                      step={50}
                      value={settings.compatibility.settleDelayMs}
                      onInput={(e) => {
                        const str = (e.target as HTMLInputElement).value.trim();
                        if (str === '') return;
                        const raw = Number(str);
                        if (!Number.isFinite(raw)) return;
                        const clamped = Math.min(3000, Math.max(0, Math.round(raw)));
                        controller.updateSettings((prev) => ({
                          ...prev,
                          compatibility: {
                            ...prev.compatibility,
                            settleDelayMs: clamped,
                          },
                        }));
                      }}
                    />
                  </div>
                  <div class="mg-hint">
                    自动模式下等待第三方脚本完成 <code class="mg-mono">120ms</code> 就地清洗后再抽取（默认 <code class="mg-mono">350ms</code>）。
                  </div>
                </div>

                <div class="mg-row-between mg-form-span-2">
                  <div>
                    <div class="mg-label">Wire 结构护栏包裹</div>
                    <div class="mg-hint">
                      默认关闭以便敏感历史原句正常走破甲转码；仅在转码破坏记忆结构 ID 时开启（用 <code class="mg-mono">{'```memograph'}</code> 围栏保护）。
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={settings.compatibility.fenceWireForGuards}
                    class={`mg-switch ${
                      settings.compatibility.fenceWireForGuards ? 'mg-switch--on' : ''
                    }`}
                    onClick={() =>
                      controller.updateSettings((prev) => ({
                        ...prev,
                        compatibility: {
                          ...prev.compatibility,
                          fenceWireForGuards: !prev.compatibility.fenceWireForGuards,
                        },
                      }))
                    }
                  >
                    <span class="mg-switch-thumb" />
                  </button>
                </div>
              </div>
            </div>
          </>
        )}

        {/* ============================================================
            SECTION 5: 开发者日志 (Dev Logs)
           ============================================================ */}
        {section === 'devlogs' && (
          <DevLogsPanel
            logs={devLogs}
            developer={settings.developer}
            controller={controller}
          />
        )}
      </div>
    </div>
  );
}

import type {
  ChapterSummaryNode,
  EntityKind,
  EntityNode,
  EventNode,
  FloorDeltaStatus,
  FloorTimeMark,
  GraphEdge,
  ProjectedGraph,
} from './graph';
import type { RecallSnapshot, TruncationPlan } from './recall';
import type {
  CleanResult,
  EmbeddingApiPreset,
  LlmApiPreset,
  MemoGraphSettings,
  RerankApiPreset,
  TagCleanRule,
} from './settings';

export type WorkbenchTab = 'atlas' | 'chronicle' | 'xray' | 'atelier';

export type FloorZone = 'active' | 'bridge' | 'far' | 'hidden';

export interface FloorChronicleItem {
  storyClock?: string;
  timeMark?: FloorTimeMark;
  extractedTimeMark?: FloorTimeMark;
  timeMarkOverridden?: boolean;
  floorId: number;
  swipeId: number;
  role: 'user' | 'assistant';
  speaker: string;
  previewText: string;
  rawText: string;
  isHidden: boolean;
  zone: FloorZone;
  status: FloorDeltaStatus;
  canKeepAsIs?: boolean;
  errorMessage?: string;
  entityCount: number;
  eventCount: number;
  edgeCount: number;
  hasMvuData: boolean;
  mvuChangedSinceExtract: boolean;
}

export interface ExtractionJobInfo {
  floorId: number;
  swipeId: number;
  stage: 'queued' | 'waiting_mvu' | 'cleaning' | 'calling_llm' | 'embedding' | 'saving';
  startedAt: number;
}

export interface MemoToast {
  id: string;
  level: 'info' | 'success' | 'warning' | 'error';
  message: string;
  createdAt: number;
}

export type DevLogLevel = 'debug' | 'info' | 'warn' | 'error';
export type DevLogScope =
  | 'llm'
  | 'embed'
  | 'extract'
  | 'recall'
  | 'mvu'
  | 'truncator'
  | 'storage'
  | 'host'
  | 'runtime'
  | 'ui';

export interface DevLogEntry {
  id: string;
  timestamp: number;
  level: DevLogLevel;
  scope: DevLogScope;
  message: string;
  detail?: unknown;
}

export interface StProfileOption {
  id: string;
  name: string;
}

export type ManualOverrideAction =
  | { type: 'set_floor_time_mark'; floorId: number; swipeId: number; mark: FloorTimeMark | null }
  | { type: 'clear_floor_time_override'; floorId: number; swipeId: number }
  | { type: 'patch_entity'; entityId: string; patch: Partial<EntityNode> }
  | { type: 'patch_event'; eventId: string; patch: Partial<EventNode> }
  | { type: 'patch_edge'; edgeId: string; patch: Partial<GraphEdge> }
  | { type: 'delete_entity'; entityId: string }
  | { type: 'delete_event'; eventId: string }
  | { type: 'delete_edge'; edgeId: string }
  | { type: 'merge_entities'; sourceEntityId: string; targetEntityId: string }
  | { type: 'toggle_lock_entity'; entityId: string }
  | { type: 'toggle_lock_event'; eventId: string }
  | { type: 'toggle_lock_edge'; edgeId: string };

export interface MemoGraphRuntimeState {
  initialized: boolean;
  workbenchOpen: boolean;
  activeTab: WorkbenchTab;
  chatId: string | null;
  characterKey: string | null;
  characterName: string;
  settings: MemoGraphSettings;
  projectedGraph: ProjectedGraph | null;
  chapters: ChapterSummaryNode[];
  compactingChapter: boolean;
  chronicle: FloorChronicleItem[];
  truncationPlan: TruncationPlan | null;
  lastRecall: RecallSnapshot | null;
  activeJobs: ExtractionJobInfo[];
  mvuDetected: boolean;
  toasts: MemoToast[];
  devLogs: DevLogEntry[];
}

export interface PresetTestResult {
  ok: boolean;
  latencyMs: number;
  detail: string;
  dimensions?: number;
}

export interface DuplicateEntitySuggestion {
  sourceId: string;
  targetId: string;
  kind: EntityKind;
  score: number;
  reason: string;
}

export interface MemoGraphController {
  generateChapterSummary(floorStart: number, floorEnd: number, options?: { force?: boolean }): Promise<ChapterSummaryNode | null>;
  deleteChapterSummary(chapterId: string): Promise<void>;
  pruneOldSpanVectors(keepRecentFloors?: number): Promise<{ deletedCount: number }>;
  getState(): MemoGraphRuntimeState;
  subscribe(listener: (state: MemoGraphRuntimeState) => void): () => void;

  openWorkbench(tab?: WorkbenchTab): void;
  closeWorkbench(): void;
  setActiveTab(tab: WorkbenchTab): void;
  dismissToast(id: string): void;

  updateSettings(updater: (prev: MemoGraphSettings) => MemoGraphSettings): Promise<void>;
  saveLlmPreset(preset: LlmApiPreset): Promise<void>;
  deleteLlmPreset(presetId: string): Promise<void>;
  saveEmbeddingPreset(preset: EmbeddingApiPreset): Promise<void>;
  deleteEmbeddingPreset(presetId: string): Promise<void>;

  fetchModelsForLlmPreset(preset: LlmApiPreset): Promise<string[]>;
  fetchModelsForEmbeddingPreset(preset: EmbeddingApiPreset): Promise<string[]>;
  testLlmPreset(preset: LlmApiPreset, options?: { useGuard?: boolean }): Promise<PresetTestResult>;
  testEmbeddingPreset(preset: EmbeddingApiPreset): Promise<PresetTestResult>;
  saveRerankPreset(preset: RerankApiPreset): Promise<void>;
  deleteRerankPreset(presetId: string): Promise<void>;
  fetchModelsForRerankPreset(preset: RerankApiPreset): Promise<string[]>;
  testRerankPreset(preset: RerankApiPreset): Promise<PresetTestResult>;
  listStConnectionProfiles(): StProfileOption[];

  previewTagCleaning(rawText: string, rulesOverride?: TagCleanRule[]): CleanResult;
  getEffectiveTagRules(): TagCleanRule[];

  extractFloor(floorId: number, options?: { force?: boolean }): Promise<void>;
  extractPendingFloors(options?: { floorStart?: number; floorEnd?: number }): Promise<{ processed: number; failed: number; skipped?: number; cancelled?: boolean }>;
  reextractFloor(floorId: number): Promise<void>;
  keepFloorAsIs(floorId: number): Promise<{ kept: number; restoredDownstream: number }>;
  keepStaleFloorsAsIs(options?: { floorStart?: number; floorEnd?: number }): Promise<{ kept: number }>;
  cancelActiveJobs(): void;

  syncTruncationRegexNow(): Promise<void>;
  runRecallPreview(queryOverride?: string): Promise<RecallSnapshot | null>;

  applyManualOverride(action: ManualOverrideAction): Promise<void>;
  getDuplicateEntitySuggestions(): Promise<DuplicateEntitySuggestion[]>;
  jumpToFloor(floorId: number): void;
  exportChatMemoryJson(options?: { includeEmbeddings?: boolean }): Promise<string>;
  exportSeasonHandover(format: 'markdown' | 'world_info'): Promise<string>;
  importChatMemoryJson(jsonText: string): Promise<void>;
  clearLegacyBrowserStorage(): Promise<{ cleared: boolean; migratedChats: number; removedLegacyChats: number; databaseDeleted: boolean }>;

  clearDevLogs(): void;
  exportDevLogsText(): string;
  exportDevLogsJson(): string;
}

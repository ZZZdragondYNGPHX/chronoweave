import type { FloorClockInfo, FloorTimeMark } from './graph';

export type SimulationVisibility = 'latent' | 'rumor' | 'surfaced';
export type SimulationItemStatus = 'active' | 'resolved' | 'diverged' | 'vetoed';
export type SimulationMode = 'pulse' | 'ripple' | 'epoch';
export type SimulationSensitivity = 'calm' | 'balanced' | 'keen';
export type SimulationInjectStyle = 'silent' | 'subtle' | 'proactive';
export interface SimulationModulesConfig {
  causalRipple: boolean; npcAutonomy: boolean; factionDynamics: boolean;
  dynamicEvents: boolean; timeProgression: boolean;
}
export interface SimulationSettings {
  enabled: boolean;
  disabledChatIds: string[];
  presetId: string | null;
  autoEnabled: boolean;
  sensitivity: SimulationSensitivity;
  injectStyle: SimulationInjectStyle;
  injectTokenBudget: number;
  modules: SimulationModulesConfig;
}
export function createDefaultSimulationSettings(): SimulationSettings {
  return { enabled: false, disabledChatIds: [], presetId: null, autoEnabled: true,
    sensitivity: 'balanced', injectStyle: 'subtle', injectTokenBudget: 600,
    modules: { causalRipple: true, npcAutonomy: true, factionDynamics: true, dynamicEvents: true, timeProgression: true } };
}
export function isSimulationEnabledForChat(settings: SimulationSettings, chatId: string | null): boolean {
  return settings.enabled && chatId !== null && chatId.length > 0 && !settings.disabledChatIds.includes(chatId);
}
export interface TensionReason {
  kind: 'causal' | 'time' | 'resonance' | 'seed' | 'cooldown' | 'routine';
  delta: number; description: string; entityIds?: string[];
}
export interface TensionState { value: number; lastLlmFloorId?: number; reasons: TensionReason[] }
export interface SimulationSource { floorId: number; swipeId: number; proseHash?: string }
export type SimulationPropagationStage =
  | 'proposed'
  | 'validated'
  | 'committed'
  | 'observable'
  | 'received'
  | 'accepted'
  | 'doubted'
  | 'rejected';

export const simulationPredicates = ['holder', 'location', 'life', 'faction', 'health'] as const;
export interface SimulationPrecondition {
  subject: string;
  predicate: typeof simulationPredicates[number];
  expectedValue: string;
}

export interface SimulationRecipientState {
  sourcePath?: SimulationSource[];
  entityId: string;
  stage: 'received' | 'accepted' | 'doubted' | 'rejected';
  floorId: number;
  swipeId?: number;
  evidenceEventId?: string;
  note?: string;
}

export interface SimulationItem {
  id: string;
  summary: string;
  visibility: SimulationVisibility;
  status: SimulationItemStatus;
  involvedEntityIds: string[];
  sourceEventIds?: string[];
  linkedOpenLoopId?: string;
  requiredStateEdgeIds?: string[];
  preconditions?: SimulationPrecondition[];
  source?: SimulationSource;
  /** Full active branch at creation; prevents later ticks from surviving an earlier Swipe change. */
  sourcePath?: SimulationSource[];
  locked?: boolean;
  /** Observable evidence, kept separate from internal motives. */
  observableSummary?: string;
  propagationStage?: SimulationPropagationStage;
  recipientStates?: SimulationRecipientState[];
}
export interface NpcAgendaRecord extends SimulationItem { entityId: string; goal: string; offstage: boolean }
export interface FactionStateRecord extends SimulationItem { entityId: string; stance: string }
export interface WorldEventClock extends SimulationItem { title: string; progress: number; triggerCondition?: string }
export interface CausalBeat extends SimulationItem { causeEventIds?: string[] }
export interface DirectorSeed {
  id: string; instruction: string; status: 'pending' | 'triggered' | 'cancelled';
  involvedEntityIds: string[]; visibility: SimulationVisibility; source?: SimulationSource; sourcePath?: SimulationSource[]; createdAt?: number;
}
export interface SimulationOperation { sourcePath: SimulationSource[]; createdAt: number }
export interface SimulationTimeOffset extends FloorTimeMark, SimulationOperation { source: SimulationSource }
export interface SimulationTickRecord {
  id: string; mode: SimulationMode; createdAt: number; status: 'ok' | 'error' | 'skipped'; errorMessage?: string;
  sourcePath?: SimulationSource[];
  tension: TensionState;
  npcAgendas: NpcAgendaRecord[]; factionStates: FactionStateRecord[];
  eventClocks: WorldEventClock[]; causalBeats: CausalBeat[];
  triggeredSeedIds: string[];
  timeAdvance?: FloorTimeMark;
  chronicle?: string;
}
export interface SimulationDelta {
  key: string; chatId: string; floorId: number; swipeId: number;
  sourcePath?: SimulationSource[];
  ticks: SimulationTickRecord[];
}
export type SimulationItemGroup = 'npcAgendas' | 'factionStates' | 'eventClocks' | 'causalBeats';
export type SimulationItemPatch = Partial<SimulationItem & NpcAgendaRecord & FactionStateRecord & WorldEventClock & CausalBeat>;
export interface SimulationItemOperation extends SimulationOperation { id: string; group: SimulationItemGroup }
export interface SimulationReception {
  group: SimulationItemGroup;
  id: string;
  claimId: string;
  summaryHash: string;
  state: SimulationRecipientState;
  createdAt?: number;
}
export interface ManualSimulationOverrides {
  receptions?: SimulationReception[];
  deletions?: SimulationItemOperation[];
  patches: Array<SimulationItemOperation & { patch: SimulationItemPatch }>;
  lockedSnapshots: Array<SimulationItemOperation & { locked: boolean; item?: SimulationItem }>;
  vetoes: Array<SimulationItemOperation & { vetoed: boolean }>;
  visibilityOverrides: Array<SimulationItemOperation & { visibility: SimulationVisibility }>;
  directorSeeds: DirectorSeed[];
  seedCancellations: Array<SimulationOperation & { id: string }>;
  timeOffsets: SimulationTimeOffset[];
}
export function createEmptyManualSimulationOverrides(): ManualSimulationOverrides {
  return { deletions: [], patches: [], lockedSnapshots: [], vetoes: [], visibilityOverrides: [], directorSeeds: [], seedCancellations: [], timeOffsets: [] };
}
export interface SimulationInjectionSnapshot {
  /** 本轮注入对应的楼层，旧快照可能未记录。 */
  floorId?: number;
  chatId: string; promptText: string; estimatedTokens: number;
  injectedItemIds: string[]; suppressedLatentCount: number;
}
export interface ProjectedSimulation {
  chatId: string; activeFloorSwipes: SimulationSource[];
  npcAgendas: Map<string, NpcAgendaRecord>; factionStates: Map<string, FactionStateRecord>;
  eventClocks: Map<string, WorldEventClock>; causalBeats: Map<string, CausalBeat>;
  directorSeeds: DirectorSeed[]; tension: TensionState;
  effectiveClock?: FloorClockInfo;
  ticks: SimulationTickRecord[];
  manualOverrides: ManualSimulationOverrides;
}
export interface SimulationMetaPayload {
  version: 3; chatId: string; overrides: ManualSimulationOverrides;
  injectionSnapshot: SimulationInjectionSnapshot | null;
}
export interface SimulationChunkPayload { version: 3; chatId: string; bucket: number; deltas: SimulationDelta[] }
export interface SimulationExportSlice {
  deltas: SimulationDelta[]; overrides: ManualSimulationOverrides; injectionSnapshot: SimulationInjectionSnapshot | null;
}
export type SimulationOverrideAction =
  | { type: 'delete'; group: SimulationItemGroup; id: string }
  | { type: 'edit'; group: SimulationItemGroup; id: string; patch: SimulationItemPatch }
  | { type: 'lock'; group: SimulationItemGroup; id: string; locked: boolean }
  | { type: 'veto'; group: SimulationItemGroup; id: string; vetoed: boolean }
  | { type: 'visibility'; group: SimulationItemGroup; id: string; visibility: SimulationVisibility }
  | { type: 'addSeed'; seed: DirectorSeed }
  | { type: 'cancelSeed'; id: string }
  | { type: 'timeAdvance'; advance: FloorTimeMark };

export function collectSimulationEntityIds(item: SimulationItem): string[] {
  return [...new Set([...item.involvedEntityIds, ...('entityId' in item && typeof item.entityId === 'string' ? [item.entityId] : [])])];
}

export function selectEligibleDirectorSeeds(simulation: ProjectedSimulation, mode: SimulationMode, triggeredSeedIds: string[]): DirectorSeed[] {
  return simulation.directorSeeds.filter(seed => seed.status === 'pending' && (mode === 'epoch' || triggeredSeedIds.includes(seed.id)))
    .slice(0, mode === 'epoch' ? 32 : 12);
}

let lastCreatedAt = 0;
/** One monotonic order for ticks and manual operations, including restored ledgers. */
export function nextSimulationCreatedAt(simulation: ProjectedSimulation, now = Date.now(), overrides = simulation.manualOverrides): number {
  const records = [...simulation.ticks, ...overrides.patches, ...overrides.lockedSnapshots, ...overrides.vetoes,
    ...overrides.visibilityOverrides, ...overrides.directorSeeds, ...overrides.seedCancellations, ...overrides.timeOffsets, ...(overrides.deletions ?? [])];
  lastCreatedAt = records.reduce((latest, record) => Math.max(latest, (record.createdAt ?? 0) + 1), Math.max(now, lastCreatedAt + 1));
  return lastCreatedAt;
}

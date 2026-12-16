import type { WorldSnapshot } from '../core/cognitive/worldModel';
import type { ClaimId, CommitmentRecord, CommitmentStatus, LoopResolution, Revision } from './cognitive';
import type { SimulationExportSlice } from './simulation';
import type { ContinuityAlert, CovenantDeltaUpdate, CovenantDraftInput, CovenantExportSlice } from './covenant';

export type EntityKind = 'character' | 'item' | 'location' | 'faction' | 'concept';

export type EventModality = 'FACT' | 'CLAIM' | 'BELIEF' | 'PLAN';

export type EdgeKind =
  | 'STATE'
  | 'CAUSES'
  | 'ENABLES'
  | 'FULFILLS'
  | 'CONTRADICTS'
  | 'KNOWS'
  | 'UNAWARE_OF'
  | 'MISBELIEVES'
  | 'CONCEALS'
  | 'SYNONYM';

export interface VectorMetadata {
  disclosureScope?: 'world' | 'public' | 'span' | 'claim';
  modelFingerprint?: string;
  representationVersion?: number;
}

export interface EntityNode {
  id: string;
  name: string;
  kind: EntityKind;
  aliases: string[];
  summary: string;
  firstFloor: number;
  lastFloor: number;
  locked?: boolean;
  embedding?: number[];
  embeddingMetadata?: VectorMetadata;
}

export interface OpenLoopInfo {
  id: string;
  description: string;
  triggerCondition: string;
  status: 'open' | 'resolved' | 'broken';
  commitmentStatus?: CommitmentStatus;
  supersededByClaimId?: ClaimId;
  resolvedAtFloor?: number;
}

export type OpenLoopRecord = OpenLoopInfo;

export function isPendingLoop(loop?: OpenLoopInfo, commitment?: CommitmentRecord): loop is OpenLoopInfo & { status: 'open' } {
  return loop?.status === 'open' && (!commitment || commitment.status === 'pending')
    && (loop.commitmentStatus === undefined || loop.commitmentStatus === 'pending');
}

/** 回放结案前的切面时，不能携带未来的取代关系。 */
export function pendingLoopSnapshot(loop: OpenLoopInfo): OpenLoopInfo {
  const { id, description, triggerCondition } = loop;
  return { id, description, triggerCondition, status: 'open', ...(loop.commitmentStatus && { commitmentStatus: 'pending' }) };
}

export interface RetrievalCuesV1 {
  version: 1;
  concepts?: string[];
  searchAliases?: string[];
  implicitCues?: string[];
  contextHint?: string;
}

export interface EventNode {
  sequence?: number;
  id: string;
  floorId: number;
  swipeId: number;
  modality: EventModality;
  actorIds: string[];
  targetIds: string[];
  atom: string;
  causalNotes?: string;
  sceneTag?: string;
  verbatimQuotes: string[];
  openLoop?: OpenLoopInfo;
  mvuDiffNotes?: string[];
  mvuDiscrepancy?: string;
  retrievalCues?: RetrievalCuesV1;
  salience: number;
  locked?: boolean;
  embedding?: number[];
  embeddingMetadata?: VectorMetadata;
}

export interface GraphEdge {
  scope?: string;
  sequence?: number;
  id: string;
  kind: EdgeKind;
  fromId: string;
  toId: string;
  label: string;
  detail?: string;
  validFromFloor: number;
  invalidAtFloor?: number;
  sourceFloor: number;
  sourceSwipeId: number;
  weight: number;
  locked?: boolean;
}

export interface EvidenceSpan {
  sequence?: number;
  id: string;
  floorId: number;
  swipeId: number;
  role: 'user' | 'assistant';
  speaker: string;
  text: string;
  entityIds: string[];
  eventIds: string[];
  embedding?: number[];
  embeddingMetadata?: VectorMetadata;
}

export type FloorDeltaStatus =
  | 'unextracted'
  | 'pending'
  | 'ok'
  | 'stale_mvu'
  | 'stale_edit'
  | 'error';

export type TimeSlot = '晨' | '午' | '暮' | '夜';

export interface FloorTimeMark {
  days?: number;
  slot?: TimeSlot;
  jump?: string;
  anchor?: string;
}

export interface FloorClockInfo {
  floorId: number;
  phase: number;
  day: number;
  slot?: TimeSlot;
  label: string;
  spanLabel?: string;
  anchor?: string;
  mark?: FloorTimeMark;
  overridden?: boolean;
}

export interface ProjectedTimeline {
  active: boolean;
  floorClocks: Map<number, FloorClockInfo>;
  milestones: FloorClockInfo[];
  currentClock?: string;
  currentAnchor?: string;
  currentAnchorLabel?: string;
}

export interface FloorDelta {
  revision?: Revision;
  timeMark?: FloorTimeMark;
  key: string; // `${chatId}::${floorId}::${swipeId}`
  chatId: string;
  floorId: number;
  swipeId: number;
  inputHash: string;
  proseHash: string;
  pairedUserProseHash?: string;
  mvuHash: string;
  extractedAt: number;
  status: Exclude<FloorDeltaStatus, 'unextracted'>;
  errorMessage?: string;
  upsertEntities: EntityNode[];
  upsertEvents: EventNode[];
  upsertEdges: GraphEdge[];
  upsertCovenants?: CovenantDraftInput[];
  covenantUpdates?: CovenantDeltaUpdate[];
  continuityAlerts?: ContinuityAlert[];
  invalidateEdgeIds: Array<{ edgeId: string; invalidAtFloor: number }>;
  resolveLoopIds: Array<{
    eventId: string;
    status: LoopResolution;
    supersededByClaimId?: ClaimId;
    resolvedAtFloor: number;
  }>;
  evidenceSpans: EvidenceSpan[];
  nextTurnHooks?: { activeEntityIds: string[]; cues: string[] };
}

export interface AlertKnowledgeGrant {
  id: string;
  alertId: string;
  active: boolean;
  /** Active grants retain the actor ID from the original alert, before any merge. */
  edge?: GraphEdge;
  sourcePath: Array<{ floorId: number; swipeId: number; proseHash?: string }>;
  createdAt: number;
}

export interface AlertGuessBelief extends Omit<AlertKnowledgeGrant, 'edge'> {
  actorId: string;
  claimId: string;
  floorId: number;
  swipeId: number;
}

export interface ManualGraphOverrides {
  alertGuessBeliefs?: AlertGuessBelief[];
  /** 所有人工编辑、撤回、锁定、合并、片段压制与时间标桩的单一真相源。 */
  revisions: Revision[];
  /** 分支作用域的哨兵知情授权（将在 P3 并入新哨兵体系）。 */
  alertKnowledgeGrants?: AlertKnowledgeGrant[];
}

export function createEmptyManualOverrides(): ManualGraphOverrides {
  return { revisions: [] };
}

export interface ProjectedGraph {
  snapshotRevision?: string | number;
  world?: WorldSnapshot;
  timeline?: ProjectedTimeline;
  chatId: string;
  activeFloorSwipes: Array<{ floorId: number; swipeId: number }>;
  entities: Map<string, EntityNode>;
  events: Map<string, EventNode>;
  edges: Map<string, GraphEdge>;
  spans: Map<string, EvidenceSpan>;
  floorDeltaStatus: Map<number, FloorDeltaStatus>;
  floorProseHashes?: Map<number, string>;
  floorActiveEntityIds?: Map<number, string[]>;
  manualOverrides: ManualGraphOverrides;
  embeddingKeys?: Map<string, string>;
  embeddingVersions?: Map<string, number>;
  invalidatedEmbeddingIds?: Set<string>;
}

export type ChapterBoundaryReason = 'scene_change' | 'time_jump' | 'commitment_resolved' | 'narrative_turn' | 'floor_cap' | 'manual';
export type ChapterPerspectiveScope = 'omniscient' | 'shared' | 'actor';
export interface ChapterSummaryNode {
  perspectiveScope?: ChapterPerspectiveScope;
  audienceEntityIds?: string[];
  sourceAssertionIds?: string[];
  sourceAssertionDigest?: string;
  sourceFloorSwipes?: Array<{ floorId: number; swipeId: number }>;
  boundaryReason?: ChapterBoundaryReason;
  id: string;
  chatId: string;
  floorStart: number;
  floorEnd: number;
  swipeSignature: string;
  sourceDeltaHash: string;
  title: string;
  storyTimeSpan?: string;
  summary: string;
  keyEntityIds: string[];
  milestoneEventIds: string[];
  netStateChanges: string[];
  status: 'ok' | 'stale';
  createdAt: number;
  embedding?: number[];
  embeddingMetadata?: VectorMetadata;
}

export interface GraphExportBundle {
  revisions?: Revision[];
  simulation?: SimulationExportSlice;
  covenants?: CovenantExportSlice;
  version: 2;
  exportedAt: number;
  chatId: string;
  deltas: FloorDelta[];
  chapters?: ChapterSummaryNode[];
  manualOverrides: ManualGraphOverrides;
}

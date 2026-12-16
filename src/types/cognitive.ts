import type { SimulationSource } from './simulation';
import type { EntityKind, EventModality, FloorTimeMark, OpenLoopInfo, RetrievalCuesV1 } from './graph';

// JSON 和宿主边界仍可输入字符串，已定型的 ID 之间不能互换。
declare const idType: unique symbol;
type Id<T extends string> = string & { readonly [idType]?: T };
export type EntityId = Id<'entity'>;
export type SourceId = Id<'source'>;
export type SpanId = Id<'span'>;
export type ClaimId = Id<'claim'>;
export type ObservationId = Id<'observation'>;
export type AssertionId = Id<'assertion'>;
export type RevisionId = Id<'revision'>;

export type CommitmentStatus = 'pending' | 'fulfilled' | 'cancelled' | 'superseded' | 'expired';
export type LoopResolution = 'resolved' | 'broken' | 'cancelled' | 'superseded' | 'expired';

export interface CommitmentRecord {
  id: string;
  claimId: ClaimId;
  description: string;
  triggerCondition: string;
  actorIds: EntityId[];
  targetIds: EntityId[];
  sourceFloor: number;
  status: CommitmentStatus;
  resolvedAtFloor?: number;
  supersededByClaimId?: ClaimId;
}

export interface Position {
  sourceId: SourceId;
  floorOrder: number;
  sequence: number;
}

export function comparePosition(a: Position, b: Position): number {
  return a.floorOrder - b.floorOrder || a.sequence - b.sequence;
}

export interface SourceRevision {
  readonly id: SourceId;
  readonly chatId: string;
  readonly messageId: string;
  readonly variantId: string;
  readonly floorId: number;
  readonly swipeId: number;
  readonly contentHash: string;
  readonly privacyErased?: boolean;
  readonly pairedUserProseHash?: string;
  readonly nextTurnHooks?: { activeEntityIds: string[]; cues: string[] };
  readonly mvuHash?: string;
  readonly role: 'user' | 'assistant' | 'system';
  readonly rawSpeaker?: string;
  readonly parent?: SourceId;
  readonly createdAt: number;
}

export interface Perception {
  channel: 'sight' | 'hearing' | 'message' | 'internal';
  audience: 'scene' | 'explicit' | 'self' | 'unknown';
  recipients?: EntityId[];
  excluded?: EntityId[];
}

export interface CognitiveSpan {
  id: SpanId;
  sourceId: SourceId;
  floorId: number;
  swipeId: number;
  start: number;
  end: number;
  sequence: number;
  role: SourceRevision['role'];
  speakerName?: string;
  speaker?: EntityId;
  text: string;
  kind: 'dialogue' | 'action' | 'thought' | 'narration' | 'document';
  blockTag?: string;
  sceneId?: string;
  perception: Perception;
}

export interface EntityRecord {
  readonly id: EntityId;
  readonly kind: EntityKind;
  canonicalName: string;
  aliases: string[];
  summary: string;
  firstFloor: number;
  lastFloor: number;
}

export interface EntityMention {
  surface: string;
  entityId: EntityId;
  sourceId: SourceId;
  spanId: SpanId;
  at: Position;
  mentionKind: 'canonical' | 'alias' | 'disguise' | 'title';
}

export type PropValue =
  | { kind: 'entity'; id: EntityId }
  | { kind: 'text'; value: string }
  | { kind: 'number'; value: number }
  | { kind: 'boolean'; value: boolean };

export interface Proposition {
  id: ClaimId;
  subject: EntityId;
  predicate: string;
  value: PropValue;
  qualifiers?: Record<string, PropValue>;
  summary?: string;
  actorIds?: EntityId[];
  targetIds?: EntityId[];
  verbatimQuotes?: string[];
  salience?: number;
  modality?: EventModality;
  sceneTag?: string;
  causalNotes?: string;
  openLoop?: OpenLoopInfo;
  retrievalCues?: RetrievalCuesV1;
  mvuDiffNotes?: string[];
  mvuDiscrepancy?: string;
}

export interface Observation {
  id: ObservationId;
  observer: EntityId;
  claim: ClaimId;
  at: Position;
  via: 'witness' | 'heard' | 'overheard' | 'read' | 'inferred' | 'remembered';
  informant?: EntityId;
  evidence: SpanId[];
}

export type Attitude = 'accepts' | 'suspects' | 'rejects' | 'suspends';
export type AssertionScope =
  | { kind: 'world' }
  | { kind: 'belief'; holder: EntityId; attitude: Attitude }
  | { kind: 'meta'; holder: EntityId; subject: EntityId; assumed: Attitude | 'unaware' };

export interface StoryInterval {
  fromClock?: string;
  toClock?: string;
  approximate?: boolean;
}

export interface Assertion {
  id: AssertionId;
  claim: ClaimId;
  scope: AssertionScope;
  acquiredAt: Position;
  validTime?: StoryInterval;
  evidence: SpanId[];
  observations: ObservationId[];
  supersedes?: AssertionId[];
  recordedIn: RevisionId;
}

type TargetKind = 'assertion' | 'entity' | 'claim';
export type RevisionOp =
  | { kind: 'register_source'; source: SourceRevision }
  | { kind: 'upsert_entity'; entity: EntityRecord }
  | { kind: 'record_mention'; mention: EntityMention }
  | { kind: 'upsert_span'; span: CognitiveSpan }
  | { kind: 'upsert_claim'; claim: Proposition; sourcePath?: SimulationSource[] }
  | { kind: 'record_observation'; observation: Observation; sourcePath?: SimulationSource[] }
  | { kind: 'assert'; value: Assertion; sourcePath?: SimulationSource[] }
  | { kind: 'retract'; sourcePath?: SimulationSource[]; id: string; targetKind?: TargetKind; reason?: 'correction' | 'user_delete' | 'stale' | 'amnesia';
      at?: Position; contentHash?: string; claimSignature?: string; originalClaimSignature?: string;
      spanRanges?: Array<{ start: number; end: number }>; occurrenceIndex?: number;
      erasedRanges?: Array<{ start: number; end: number }> }
  | { kind: 'pin'; id: string; targetKind?: TargetKind; sourceId?: SourceId; spanId?: SpanId; expectedContentHash?: string }
  | { kind: 'unpin'; id: string }
  | { kind: 'merge_entity'; from: EntityId; into: EntityId }
  | { kind: 'suppress_spans'; spans: SpanId[]; mode: 'memory_only' | 'privacy_erase'; preserveClaims?: boolean }
  | { kind: 'set_time_mark'; floorId: number; swipeId: number; mark: FloorTimeMark | null; clear?: boolean }
  | { kind: 'resolve_loop'; claimId: ClaimId; status: LoopResolution; supersededByClaimId?: ClaimId; at: Position; evidence?: SpanId[] };

export interface Revision {
  id: RevisionId;
  parent?: RevisionId;
  chatId: string;
  sourceId?: SourceId;
  createdAt: number;
  operations: RevisionOp[];
  /** 人工操作生效时的叙事位置，独立于被编辑证据的位置。 */
  effectiveFloor?: number;
}

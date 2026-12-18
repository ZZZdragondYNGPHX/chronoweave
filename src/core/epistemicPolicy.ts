import type { EntityNode, EvidenceSpan, ProjectedGraph } from '../types/graph';
import type { RecallPerspective } from '../types/recall';
import { isCovenantStageEnabledForChat, type CovenantStageSettings, type EpistemicGuardMode } from '../types/settings';
import { isRestrictedSpan } from './cognitive/spanSplitter';
import { isPlayerEntity } from './covenantEngine';
import { hashJson } from './hash';
import { normalizeForIndex } from './tokenizer';

export interface AccessPolicy {
  mode: EpistemicGuardMode;
  policyRevision: string;
  perspective: RecallPerspective;
  audienceEntityIds: string[];
  speakerEntityId?: string;
  onstageNpcIds: string[];
  failClosedReason?: 'unresolved_group_speaker' | 'ambiguous_floor_mapping';
  maskNearFloorExplicitTags: boolean;
  maskNearFloorParentheticalThoughts: boolean;
  dualPassEnabled: boolean;
}

export function requiresIsolatedGeneration(policy: AccessPolicy) {
  return policy.mode === 'scene_partitioned' && policy.dualPassEnabled && policy.onstageNpcIds.length >= 2;
}

export interface AccessPolicyInput {
  chatId: string;
  authorityGraph: ProjectedGraph;
  effectiveMaxFloor: number;
  covenantSettings: CovenantStageSettings;
  characterName?: string;
  draftedSpeakerName?: string | null;
  unresolvedGroupDraft?: boolean;
  lockedSpeakerEntityId?: string;
  userName?: string;
}

function matchingCharacters(characters: Iterable<EntityNode>, name?: string | null) {
  if (!name?.trim()) return [];
  const key = normalizeForIndex(name.trim());
  return [...characters].filter(e => e.kind === 'character' &&
    [e.name, ...e.aliases].some(value => normalizeForIndex(value.trim()) === key));
}

function isPublicSceneSpan(graph: ProjectedGraph, span: EvidenceSpan) {
  const world = graph.world;
  if (span.role !== 'assistant' || !world) return false;
  const status = graph.floorDeltaStatus.get(span.floorId);
  if (status !== 'ok' && status !== 'stale_mvu') return false;
  const source = world.spans.get(span.id);
  return !!source && !world.erasedSourceIds.has(source.sourceId) && !world.erasedSpanIds.has(span.id)
    && !isRestrictedSpan(source) && source.perception.audience === 'scene'
    && !source.perception.recipients && !source.perception.excluded?.length;
}

function activeCharacters(graph: ProjectedGraph, floor: number, characters: Map<string, EntityNode>) {
  // Count public assistant floors even without actors. Pending extractions and private
  // interludes must neither evict the scene nor extend it past two public turns.
  let latest = -1, previous = -1;
  for (const span of graph.spans.values()) {
    const id = span.floorId;
    if (id > floor || id <= previous || id === latest || !isPublicSceneSpan(graph, span)) continue;
    if (id > latest) {
      previous = latest;
      latest = id;
    } else previous = id;
  }
  if (latest < 0) return [];

  // Any cross-floor or non-public evidence disqualifies the entire event.
  const publicEvents = new Map<string, boolean>();
  for (const span of graph.spans.values()) {
    const visible = (span.floorId === latest || span.floorId === previous) && isPublicSceneSpan(graph, span);
    for (const id of span.eventIds) {
      const event = graph.events.get(id);
      if (!event || (event.floorId !== latest && event.floorId !== previous)) continue;
      publicEvents.set(id, event.floorId === span.floorId && visible && publicEvents.get(id) !== false);
    }
  }
  const current = new Set<string>(), prior = new Set<string>();
  for (const event of graph.events.values()) {
    if (event.floorId !== latest && event.floorId !== previous) continue;
    if (event.modality !== 'FACT' || !publicEvents.get(event.id)) continue;
    const active = event.floorId === latest ? current : prior;
    for (const id of event.actorIds) if (characters.has(id)) active.add(id);
  }
  return [...(current.size ? current : prior)];
}

/** No query, intent, or retrieval result participates in the authorization decision. */
export function resolveAccessPolicy(input: AccessPolicyInput): AccessPolicy {
  const { authorityGraph: graph, effectiveMaxFloor: floor, covenantSettings: settings } = input;
  const mode = isCovenantStageEnabledForChat(settings, input.chatId) ? settings.epistemicGuardMode : 'off';
  const cast = [...graph.entities.values()].filter(entity => entity.kind === 'character' && entity.firstFloor <= floor);
  const characters = new Map(cast.filter(entity => !isPlayerEntity(entity, input.userName)).map(entity => [entity.id, entity]));
  const restricted = mode === 'strict_speaker' || mode === 'scene_partitioned';
  const draft = input.draftedSpeakerName?.trim();
  const matches = draft ? matchingCharacters(cast, draft) : matchingCharacters(characters.values(), input.characterName);
  const ambiguousDraft = !!draft && matches.length >= 2;
  const playerDraft = !!draft && (matches.some(entity => !characters.has(entity.id))
    || !!input.userName?.trim() && normalizeForIndex(draft) === normalizeForIndex(input.userName.trim()));
  const failed = restricted && (Boolean(input.unresolvedGroupDraft) || ambiguousDraft || playerDraft);
  const speaker = failed || playerDraft ? undefined
    : !draft && input.lockedSpeakerEntityId ? characters.get(input.lockedSpeakerEntityId)
    : matches.length === 1 ? matches[0] : undefined;
  // A valid ST draft can predate its first extraction. Never borrow the current scene's audience.
  const active = failed || (draft ? !speaker : input.lockedSpeakerEntityId) ? [] : activeCharacters(graph, floor, characters);
  const onstageNpcIds = [...new Set(speaker ? [speaker.id, ...active] : active)];
  const audienceEntityIds = mode === 'scene_partitioned' ? [...onstageNpcIds] : mode === 'strict_speaker' && speaker ? [speaker.id] : [];
  const perspective: RecallPerspective = restricted ? { mode: 'character', entityIds: [...audienceEntityIds] } : { mode: 'omniscient' };
  const flags = {
    maskNearFloorExplicitTags: settings.maskNearFloorExplicitTags || mode === 'scene_partitioned' && settings.dualPassIsolatedGeneration,
    maskNearFloorParentheticalThoughts: settings.maskNearFloorParentheticalThoughts,
    dualPassEnabled: settings.dualPassIsolatedGeneration,
  };
  return {
    mode, perspective, audienceEntityIds, onstageNpcIds, ...flags,
    policyRevision: hashJson([mode, flags, settings.dualPassPresetId, failed]),
    speakerEntityId: speaker?.id,
    ...(failed && { failClosedReason: 'unresolved_group_speaker' as const }),
  };
}

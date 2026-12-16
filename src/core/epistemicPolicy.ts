import type { EntityNode, ProjectedGraph } from '../types/graph';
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

// Only the latest active scene counts. A target, a user mention or an offstage actor
// is not evidence of attendance. Hooks cannot promote a private-only participant.
function activeCharacters(graph: ProjectedGraph, floor: number, characters: Map<string, EntityNode>) {
  const recent = new Map<string, boolean>();
  for (const span of graph.spans.values()) {
    if (span.floorId > floor || span.floorId < floor - 2) continue;
    const source = graph.world?.spans.get(span.id);
    const publicScene = span.role === 'assistant' && (!source || (!isRestrictedSpan(source)
      && source.perception.audience === 'scene' && !source.perception.recipients && !source.perception.excluded?.length));
    for (const id of span.eventIds) {
      const sameFloor = graph.events.get(id)?.floorId === span.floorId;
      recent.set(id, sameFloor && publicScene && recent.get(id) !== false);
    }
  }
  const participants = new Map<number, Set<string>>();
  for (const event of graph.events.values()) {
    if (event.floorId > floor || event.floorId < floor - 2) continue;
    if (event.modality !== 'FACT' || recent.get(event.id) !== true) continue;
    if (!participants.has(event.floorId)) participants.set(event.floorId, new Set());
    for (const id of event.actorIds) if (characters.has(id)) participants.get(event.floorId)!.add(id);
  }
  for (let age = 0; age <= 2; age++) {
    const f = floor - age;
    const active = participants.get(f) ?? new Set<string>();
    if (active.size) return [...active];
  }
  return [];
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

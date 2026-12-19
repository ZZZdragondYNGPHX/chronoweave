import type { EntityNode, EvidenceSpan, ProjectedGraph } from '../types/graph';
import type { RecallPerspective, RecallScope } from '../types/recall';
import { isCovenantStageEnabledForChat, type CovenantStageSettings, type EpistemicGuardMode } from '../types/settings';
import { isRestrictedSpan } from './cognitive/spanSplitter';
import { isPlayerEntity } from './covenantEngine';
import { hashJson } from './hash';
import { normalizeForIndex } from './tokenizer';

export interface AccessPolicy {
  mode: EpistemicGuardMode;
  policyRevision: string;
  recallScope: RecallScope;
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
  isGroupChat?: boolean;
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

function isPublicSpan(graph: ProjectedGraph, span: EvidenceSpan) {
  const world = graph.world;
  const source = world?.spans.get(span.id);
  if (!world || !source || world.erasedSourceIds.has(source.sourceId) || world.erasedSpanIds.has(span.id)
    || world.suppressedSpanIds.has(span.id) || isRestrictedSpan(source)) return false;
  // 配对玩家楼可仅随助手楼抽取，没有独立的抽取状态。
  const status = graph.floorDeltaStatus.get(span.floorId);
  if (status !== 'ok' && status !== 'stale_mvu'
    && !(span.role === 'user' && (!status || status === 'unextracted'))) return false;
  const { channel, audience, recipients, excluded } = source.perception;
  return audience === 'scene' && !recipients && !excluded?.length && channel !== 'internal';
}

function activeCharacters(graph: ProjectedGraph, floor: number, npcs: Map<string, EntityNode>, players: Set<string>) {
  // 即使没有演员也计入窗口，私密过场和待抽取楼不挤掉公开场景。
  let latest = -1, previous = -1;
  for (const span of graph.spans.values()) {
    const id = span.floorId;
    if (id > floor || id <= previous || id === latest || span.role !== 'assistant' || !isPublicSpan(graph, span)) continue;
    if (id > latest) {
      previous = latest;
      latest = id;
    } else previous = id;
  }

  if (latest < 0) return { npcIds: [], playerIds: [] };

  // 事实的每段证据都必须来自本楼或紧邻的配对公开玩家楼。
  const publicEvents = new Map<string, boolean>();
  for (const span of graph.spans.values()) {
    for (const id of span.eventIds) {
      const event = graph.events.get(id);
      if (event?.modality !== 'FACT' || (event.floorId !== latest && event.floorId !== previous)) continue;
      if (publicEvents.get(id) === false) continue;
      const paired = span.role === 'user' && span.floorId === event.floorId - 1;
      const sameFloor = span.role === 'assistant' && span.floorId === event.floorId;
      publicEvents.set(id, (sameFloor || paired) && isPublicSpan(graph, span));
    }
  }
  const current = new Set<string>(), prior = new Set<string>();
  for (const event of graph.events.values()) {
    if (!publicEvents.get(event.id)) continue;
    const active = event.floorId === latest ? current : prior;
    for (const id of event.actorIds) active.add(id);
  }
  const latestNpcs = [...current].filter(id => npcs.has(id));
  const npcIds = latestNpcs.length ? latestNpcs : [...prior].filter(id => npcs.has(id));
  const playerIds = [...players].filter(id => current.has(id) || prior.has(id));
  return { npcIds, playerIds };
}

/** No query, intent, or retrieval result participates in the authorization decision. */
export function resolveAccessPolicy(input: AccessPolicyInput): AccessPolicy {
  const { authorityGraph: graph, effectiveMaxFloor: floor, covenantSettings: settings } = input;
  const mode = isCovenantStageEnabledForChat(settings, input.chatId) ? settings.epistemicGuardMode : 'off';
  const cast = [...graph.entities.values()].filter(entity => entity.kind === 'character' && entity.firstFloor <= floor);
  const players = new Set(cast.filter(entity => isPlayerEntity(entity, input.userName)).map(entity => entity.id));
  const characters = new Map(cast.filter(entity => !players.has(entity.id)).map(entity => [entity.id, entity]));
  const restricted = mode === 'strict_speaker' || mode === 'scene_partitioned';
  const draft = input.draftedSpeakerName?.trim();
  const matches = draft ? matchingCharacters(cast, draft)
    : mode === 'strict_speaker' && input.isGroupChat ? [] : matchingCharacters(characters.values(), input.characterName);
  const ambiguousDraft = !!draft && matches.length >= 2;
  const playerDraft = !!draft && (matches.some(entity => !characters.has(entity.id))
    || !!input.userName?.trim() && normalizeForIndex(draft) === normalizeForIndex(input.userName.trim()));
  const failed = restricted && (Boolean(input.unresolvedGroupDraft) || ambiguousDraft || playerDraft);
  let speaker = failed || playerDraft ? undefined
    : !draft && input.lockedSpeakerEntityId ? characters.get(input.lockedSpeakerEntityId)
    : matches.length === 1 ? matches[0] : undefined;
  // A valid ST draft can predate its first extraction. Never borrow the current scene's audience.
  const { npcIds, playerIds } = failed || (draft ? !speaker : input.lockedSpeakerEntityId)
    ? { npcIds: [], playerIds: [] } : activeCharacters(graph, floor, characters, players);
  const onstageNpcIds = [...new Set(speaker ? [speaker.id, ...npcIds] : npcIds)];
  if (mode === 'strict_speaker' && !input.isGroupChat && !failed && !draft && !input.lockedSpeakerEntityId
    && matches.length === 0 && onstageNpcIds.length === 1) speaker = characters.get(onstageNpcIds[0]);
  const audienceEntityIds = mode === 'scene_partitioned' ? [...onstageNpcIds] : mode === 'strict_speaker' && speaker ? [speaker.id] : [];
  if (mode === 'scene_partitioned' && !onstageNpcIds.length && playerIds.length === 1) audienceEntityIds.push(playerIds[0]);
  const perspective: RecallPerspective = restricted ? { mode: 'character', entityIds: [...audienceEntityIds] } : { mode: 'omniscient' };
  const flags = {
    maskNearFloorExplicitTags: settings.maskNearFloorExplicitTags || mode === 'scene_partitioned' && settings.dualPassIsolatedGeneration,
    maskNearFloorParentheticalThoughts: settings.maskNearFloorParentheticalThoughts,
    dualPassEnabled: settings.dualPassIsolatedGeneration,
  };
  const recallScope = mode === 'scene_partitioned' && !flags.dualPassEnabled && audienceEntityIds.length >= 2
    ? 'union' : 'intersection';
  return {
    mode, perspective, audienceEntityIds, onstageNpcIds, recallScope, ...flags,
    policyRevision: hashJson([mode, flags, settings.dualPassPresetId, failed, recallScope]),
    speakerEntityId: speaker?.id,
    ...(failed && { failClosedReason: 'unresolved_group_speaker' as const }),
  };
}

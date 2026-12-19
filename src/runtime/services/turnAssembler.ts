import type { NearFloorMaskDiffPreview, RerollIntent } from '../../types/runtime';
import type { ChatMessage } from '../../st/hostBridge';
import { mapInterceptorFloors } from '../../st/truncator';
import { collectMaskedSentExclusions, maskChatCopy, MASKED_FLOOR, withPromptSource } from '../../core/chatCopyMasker';
import { requiresIsolatedGeneration, resolveAccessPolicy } from '../../core/epistemicPolicy';
import type { FloorDelta, ProjectedGraph } from '../../types/graph';
import type { EpistemicGuardMode, LlmApiPreset, MemoGraphSettings } from '../../types/settings';
import { isCovenantStageEnabledForChat } from '../../types/settings';
import { projectVisibleCovenant, resolveTurnStageContext, type TurnStageContextInput } from '../../core/cognitiveStage';
import { covenantBreakEvidence, projectCovenants } from '../../core/covenantEngine';
import type { RecallPerspective, RecallScope, TruncationPlan } from '../../types/recall';
import { isFloorDeltaValid } from '../../core/ledger';
import { exclusionDigest, filterByPerspective, type PerspectiveExclusions } from '../../core/epistemic';
import { sliceProjectedGraphAsOfFloor } from '../../core/temporal';
import { hashJson, hashText } from '../../core/hash';
import { resolveApiEndpoint } from '../../core/llmClient';
import { resolveEffectiveLlmGuard } from '../../core/llmGuard';
import { cleanTagsWithMapping } from '../../core/tagCleaner';
import { classifyRecallIntent } from '../../core/queryPlanner';
import { type RuntimeSession, branchSignatureFor, truncationSignatureFor, type RuntimeActions } from './runtimeSession';
import { retrievalPresets } from './settingsService';

export function visibleRecallGraph(graph: ProjectedGraph, authority: ProjectedGraph, perspective: RecallPerspective, asOfFloor?: number,
  combine: RecallScope = 'intersection', exclusions?: PerspectiveExclusions): ProjectedGraph {
  return recallProjection(graph, authority, perspective, asOfFloor, combine, exclusions).graph;
}

function recallProjection(graph: ProjectedGraph, authority: ProjectedGraph, perspective: RecallPerspective, asOfFloor?: number,
  combine: RecallScope = 'intersection', exclusions?: PerspectiveExclusions) {
  if (perspective.mode !== 'character') return { graph, secretFloors: new Set<number>() };
  const view = filterByPerspective(authority, perspective, {
    entities: [...graph.entities.values()], events: [...graph.events.values()],
    edges: [...graph.edges.values()], spans: [...graph.spans.values()], asOfFloor,
  }, { combine, ...exclusions });
  // Do not retain an omniscient world, manual revisions or embeddings on a local query view.
  const projected: ProjectedGraph = { chatId: graph.chatId, activeFloorSwipes: graph.activeFloorSwipes, floorDeltaStatus: graph.floorDeltaStatus,
    manualOverrides: { revisions: [] }, timeline: view.timeline,
    entities: new Map(view.entities!.map(entity => [entity.id, entity])),
    events: new Map(view.events!.map(event => [event.id, event])),
    edges: new Map(view.edges!.map(edge => [edge.id, edge])),
    spans: new Map(view.spans!.map(span => [span.id, span])),
  };
  return { graph: projected, secretFloors: view.secretFloors, unionRestrictions: view.eventKnownBy && {
    events: Object.fromEntries(view.eventKnownBy), spans: Object.fromEntries(view.spanKnownBy!),
    entities: Object.fromEntries(view.entityKnownBy!), edges: Object.fromEntries(view.edgeKnownBy!),
    secretFloors: [...view.secretFloors].sort((a, b) => a - b), secretTerms: [...view.secretTerms].sort(),
  } };
}

// hashJson sorts object keys. Convert keyed collections explicitly so insertion order
// is immaterial and the projection source (which can include a later Swipe) stays out.
function rollProjection(graph: ProjectedGraph) {
  return {
    entities: Object.fromEntries(graph.entities), events: Object.fromEntries(graph.events),
    edges: Object.fromEntries(graph.edges), spans: Object.fromEntries(graph.spans),
    embeddingKeys: Object.fromEntries(graph.embeddingKeys ?? []),
    embeddingVersions: Object.fromEntries(graph.embeddingVersions ?? []),
    invalidatedEmbeddings: [...(graph.invalidatedEmbeddingIds ?? [])].sort(),
    floorClocks: Object.fromEntries(graph.timeline?.floorClocks ?? []),
  };
}

function rollLlmConfig(preset?: LlmApiPreset) {
  if (!preset) return;
  const { id, protocol, stProfileId, model, stream, temperature, maxTokens, timeoutSec, thinkingEffort, excludedParams } = preset;
  const url = protocol === 'st_profile' ? undefined : resolveApiEndpoint(preset.baseUrl, { kind: 'llm', protocol, model, stream }).url;
  return { id, protocol, stProfileId, url, model, stream, temperature, maxTokens, timeoutSec, thinkingEffort, excludedParams };
}

export type TurnAssemblyResult = ReturnType<TurnAssembler['prepareTurn']>;
export type PreparedTurn = Extract<TurnAssemblyResult, { failClosedReason: undefined }> & {
  reroll?: RerollIntent;
};

// Legacy sources without independent span permissions have to prove the whole
// floor before even local intent detection may use it.
function wholeFloorVisible(graph: ProjectedGraph, perspective: RecallPerspective, delta: FloorDelta, text: string, asOfFloor?: number) {
  const { floorId } = delta;
  if (!isFloorDeltaValid(delta) || graph.floorDeltaStatus.get(floorId) !== 'ok') return false;
  const events = [...graph.events.values()].filter(event => event.floorId === floorId);
  const spans = delta.evidenceSpans.filter(span => span.floorId === floorId);
  const view = filterByPerspective(graph, perspective, { events, spans, asOfFloor });
  if (!events.length || view.events!.length !== events.length || view.spans!.length !== spans.length) return false;
  if (delta.upsertEvents.some(event => graph.world?.retractions.has(event.id) || !graph.events.has(event.id))) return false;
  const evidence = spans.map(span => span.text).join('');
  return !spans.length || hashText(evidence) === delta.proseHash && evidence === text.replace(/[\r\n]+/g, '');
}

export class TurnAssembler {
  constructor(
    private readonly session: RuntimeSession,
    private readonly actions: Pick<RuntimeActions,
      'computeDeltaOverrideContentKey' | 'getOrBuildHistoricalGraph' | 'projectWorld' | 'recallChapters'>,
  ) {}

  private maskingInputs(authorityGraph: ProjectedGraph, plan: TruncationPlan) {
    const { session } = this, { host, state: { settings } } = session, { chatId } = authorityGraph;
    const rules = session.getEffectiveTagRules();
    const cleanProse = (raw: string) => cleanTagsWithMapping(raw, rules, { stripInvisibleChars: settings.compatibility.stripInvisibleChars });
    const chat = host.chat;
    const sent = new Set(plan.sentFloorIds);
    const erasedFloors = session.resolveErasedFloors(authorityGraph, chat);
    const active = new Map<number, FloorDelta>();
    for (const delta of session.deltas) {
      if (!sent.has(delta.floorId) || delta.chatId !== chatId || delta.swipeId !== (chat[delta.floorId]?.swipe_id ?? 0)) continue;
      const latest = active.get(delta.floorId);
      if (!latest || latest.extractedAt <= delta.extractedAt) active.set(delta.floorId, delta);
    }
    return { cleanProse, chat, sent, active, erasedFloors };
  }

  private maskingPolicy(authorityGraph: ProjectedGraph, plan: TruncationPlan, explicit?: RecallPerspective, mode?: EpistemicGuardMode) {
    const { session } = this, { host, state } = session;
    const access = {
      chatId: authorityGraph.chatId, authorityGraph, effectiveMaxFloor: authorityGraph.activeFloorSwipes.at(-1)?.floorId ?? -1,
      covenantSettings: mode ? { ...state.settings.covenant, epistemicGuardMode: mode } : state.settings.covenant,
      userName: host.userName, characterName: host.characterName, draftedSpeakerName: explicit ? null : state.draftedSpeakerName,
      isGroupChat: Boolean(host.groupId), unresolvedGroupDraft: !explicit && session.unresolvedGroupDraft,
    };
    const policy = resolveAccessPolicy(access);
    if (explicit) {
      policy.recallScope = 'intersection';
      policy.perspective = structuredClone(explicit);
      policy.audienceEntityIds = explicit.entityIds?.slice() ?? [];
      if (explicit.mode === 'character') {
        if (mode !== 'off' && mode !== 'advisory_affirmative') {
          policy.mode = 'strict_speaker';
          policy.maskNearFloorExplicitTags = true;
        }
        policy.speakerEntityId = policy.audienceEntityIds.length === 1 ? policy.audienceEntityIds[0] : undefined;
        policy.onstageNpcIds = policy.audienceEntityIds.slice();
        policy.policyRevision = hashJson([policy.policyRevision, policy.mode, policy.recallScope,
          policy.maskNearFloorExplicitTags, policy.speakerEntityId, policy.onstageNpcIds]);
      }
    }
    const maskRestricted = (policy.mode === 'scene_partitioned' || policy.mode === 'strict_speaker')
      && (policy.maskNearFloorExplicitTags || requiresIsolatedGeneration(policy));
    const inputs = this.maskingInputs(authorityGraph, plan);
    const masking = maskRestricted || plan.sentFloorIds.some(id => inputs.erasedFloors.has(id));
    return { access, policy, maskRestricted, masking, ...inputs };
  }

  private checkFloorEvidence(graph: ProjectedGraph, perspective: RecallPerspective, floorIds: number[],
    result: ReturnType<typeof maskChatCopy>, active: Map<number, FloorDelta>, erased: Set<number>,
    maskRestricted: boolean, masking: boolean) {
    const clean = (text: string) => text === MASKED_FLOOR ? '' : this.session.previewTagCleaning(text).cleanedProse;
    const maskedMessages = new Map(floorIds.map((id, i) => [id, result.maskedMessages[i]]));
    const texts = new Map(floorIds.map(id => [id, clean(maskedMessages.get(id)!.mes)]));
    const stripped = new Set(result.report.strippedBlockFloors);
    const spanMasked = (delta: FloorDelta) => (maskRestricted || erased.has(delta.floorId))
      && graph.floorDeltaStatus.get(delta.floorId) === 'ok' && delta.evidenceSpans.some(span => span.floorId === delta.floorId)
      && (!!delta.revision || stripped.has(delta.floorId));
    // Legacy evidence describes the original whole floor. Keep recall on the final
    // prompt text, but prove it against the intact body before ST's regex pass.
    const evidenceText = (id: number, text: string) => masking && this.session.host.chat[id]
      ? clean(this.session.host.chat[id].mes) : text;
    const checkedWholeFloors = new Set<number>();
    if (perspective.mode === 'character') for (const id of floorIds) {
      const delta = active.get(id), text = texts.get(id), message = maskedMessages.get(id)!;
      // 未抽取的新消息已经按显式块脱敏。只有旧 Delta 缺少独立片段授权时，才要求整楼证明。
      if (!text || message.is_user || (delta ? spanMasked(delta) : masking)) continue;
      if (delta && wholeFloorVisible(graph, perspective, delta, evidenceText(id, text))) {
        checkedWholeFloors.add(id);
        continue;
      }
      texts.set(id, '');
    }
    return { texts, maskedMessages, checkedWholeFloors, stripped, spanMasked, clean, evidenceText };
  }

  previewNearFloorMasking(options: { mode?: EpistemicGuardMode; perspective?: RecallPerspective } = {}): NearFloorMaskDiffPreview | null {
    const { session } = this, { host, state } = session;
    const { projectedGraph: graph, truncationPlan: plan } = state;
    if (session.disposed || !graph || !plan || host.chatId !== graph.chatId || session.loadedChatId !== graph.chatId) return null;
    const { policy, chat, cleanProse, erasedFloors } = this.maskingPolicy(graph, plan, options.perspective, options.mode);
    const floorIds = plan.sentFloorIds;
    if (floorIds.some(id => !chat[id])) return null;
    const chatCopy = floorIds.map(id => ({ ...chat[id] }));
    const result = maskChatCopy({ chatCopy, floorIds, world: graph.world,
      authorityGraph: graph, policy, cleanProse, erasedFloors });
    const { report, maskedMessages } = result;
    const floors: NearFloorMaskDiffPreview['floors'] = floorIds.map((floorId, i) => {
      const message = chatCopy[i], originalText = message.mes, maskedText = maskedMessages[i].mes;
      const changed = originalText !== maskedText, fullyMasked = maskedText === MASKED_FLOOR;
      const strippedBlockCount = report.strippedByFloor.get(floorId) ?? 0;
      const reasons: string[] = [];
      if (changed) {
        if (policy.failClosedReason) reasons.push(policy.failClosedReason);
        if (erasedFloors.has(floorId)) reasons.push('privacy_erase');
        if (strippedBlockCount) reasons.push('restricted_block');
        if (report.diagnostics.some(d => d.code === 'ambiguous_floor_mapping' && d.floorId === floorId)) reasons.push('ambiguous_floor_mapping');
        if (!reasons.length) reasons.push('missing_span_evidence');
      }
      return { floorId, role: message.is_system ? 'system' : message.is_user ? 'user' : 'assistant',
        speaker: erasedFloors.has(floorId) ? '' : message.name ?? '', originalText: erasedFloors.has(floorId) ? '' : originalText, maskedText, changed, fullyMasked, strippedBlockCount, reasons };
    });
    return { mode: policy.mode, perspective: policy.perspective, floors, totalFloors: floors.length,
      changedFloors: floors.filter(f => f.changed).length, fullyMaskedFloors: floors.filter(f => f.fullyMasked).length, strippedBlocks: report.strippedBlocks };
  }

  prepareTurn(projected: ProjectedGraph, plan: TruncationPlan, queryOverride?: string,
    apiView?: { perspective?: RecallPerspective }, chatCopy?: readonly ChatMessage[], generationType?: string) {
    const { session } = this, { host, state } = session, { settings } = state;
    const { graph, authorityGraph: historicalAuthority } = this.actions.getOrBuildHistoricalGraph(projected, plan, !apiView);
    const authorityGraph = historicalAuthority.activeFloorSwipes.length === projected.activeFloorSwipes.length ? projected : historicalAuthority;
    const { chatId } = authorityGraph;
    const effectiveMaxFloor = authorityGraph.activeFloorSwipes.at(-1)?.floorId ?? -1;
    const { access, policy, maskRestricted, masking, cleanProse, chat, sent, active, erasedFloors } = this.maskingPolicy(authorityGraph, plan, apiView?.perspective);
    if (policy.failClosedReason) return { failClosedReason: policy.failClosedReason, failClosedDetail: { stage: 'policy', reason: policy.failClosedReason } };
    const { perspective } = policy;
    const restricted = perspective.mode === 'character';
    const expected = new Set([...plan.sentFloorIds, ...plan.truncatedFloorIds]);
    const floorIds = chatCopy && mapInterceptorFloors(chatCopy, chat, host.toolCallingSupported);
    const byFloor = new Map<number, ChatMessage>();
    const mappingWarnings: { reason: string; floorId?: number; error?: unknown }[] = [];
    if (chatCopy && floorIds) {
      for (const [index, id] of floorIds.entries()) {
        const message = chatCopy[index];
        if (!message.is_system && !expected.has(id)) mappingWarnings.push({ reason: 'unexpected_floor', floorId: id });
        if (!sent.has(id) || !chat[id]) continue;
        if (byFloor.has(id)) { mappingWarnings.push({ reason: 'duplicate_floor', floorId: id }); continue; }
        if (!!message.is_user !== !!chat[id].is_user || !!message.is_system !== !!chat[id].is_system) {
          mappingWarnings.push({ reason: 'role_mismatch', floorId: id });
          continue;
        }
        if ((message.swipe_id ?? 0) !== (chat[id].swipe_id ?? 0) || message.name !== chat[id].name) {
          mappingWarnings.push({ reason: 'source_conflict', floorId: id });
        }
        byFloor.set(id, { ...message });
      }
    } else {
      for (const id of sent) if (chat[id]) byFloor.set(id, { ...chat[id] });
    }
    for (const id of sent) if (!byFloor.has(id)) mappingWarnings.push({ reason: 'missing_floor', floorId: id });
    const sentFloorIds = plan.sentFloorIds.filter(id => byFloor.has(id));
    // Only reasoning metadata needs the original coreChat positions. The copy already has ST's body edits.
    let sources: ReturnType<typeof host.promptSources> | undefined;
    if (masking && floorIds) {
      const coreFloorIds = chat.flatMap((message, id) => expected.has(id)
        && (!message.is_system || host.toolCallingSupported && Array.isArray(message.extra?.tool_invocations)) ? [id] : []);
      try {
        sources = host.promptSources(chat, coreFloorIds, sent, generationType);
      } catch (error) {
        mappingWarnings.push({ reason: 'prompt_transform_failed', error });
      }
    }
    const sentMessages = sentFloorIds.map(id => {
      const message = byFloor.get(id)!;
      return masking ? withPromptSource(message, sources?.get(id) ?? { raw: chat[id].mes }) : message;
    });
    const newest = [...sentFloorIds].reverse();
    const queryFloorId = newest.find(id => chat[id].is_user) ?? newest[0];
    // Only explicit or withheld excerpts are checked against public proposals.
    const withheld = chatCopy && requiresIsolatedGeneration(policy) ? new Set<string>() : undefined;
    const onWithheldText = withheld && ((text: string) => { if (text.trim()) withheld.add(text); });
    const maskResult = maskChatCopy({ chatCopy: sentMessages, floorIds: sentFloorIds, queryFloorId,
      world: authorityGraph.world, authorityGraph, cleanProse, erasedFloors, policy, onWithheldText });
    for (const diagnostic of maskResult.report.diagnostics) {
      if (diagnostic.code === 'ambiguous_floor_mapping') mappingWarnings.push({ reason: diagnostic.reason, floorId: diagnostic.floorId });
    }

    // Keep the ST copy in its original format. Only the text used for recall is tag-cleaned.
    const { texts, maskedMessages, checkedWholeFloors, stripped, spanMasked, clean, evidenceText } = this.checkFloorEvidence(
      authorityGraph, perspective, sentFloorIds, maskResult, active, erasedFloors, maskRestricted, masking);
    const override = queryOverride === undefined ? undefined : clean(masking
      ? maskChatCopy({ chatCopy: [{ mes: queryOverride, is_user: true }], policy }).sanitizedQueryText
      : queryOverride);

    const maskedSentExclusions = authorityGraph.world && (policy.recallScope === 'union' || maskRestricted)
      ? collectMaskedSentExclusions(authorityGraph.world, sentFloorIds, sentMessages, maskResult, policy.recallScope) : undefined;
    const projection = recallProjection(authorityGraph, authorityGraph, perspective, undefined, policy.recallScope, maskedSentExclusions);
    const { graph: visible, secretFloors } = projection;

    const live = state.projectedCovenants;
    const covenantsFor = (view: ProjectedGraph) => {
      if (!live || view === state.projectedGraph) return live;
      const through = view.activeFloorSwipes.at(-1)?.floorId ?? -1;
      return projectCovenants({ graph: view, deltas: session.deltas, manualOverrides: live.manualOverrides, ...session.covenantContext(),
        activeFloorSwipes: projected.activeFloorSwipes.filter(source => source.floorId <= through), activeProseHashes: projected.floorProseHashes });
    };
    let projectedCovenants = covenantsFor(authorityGraph);
    const hiddenFloors = new Set(plan.hiddenFloorIds);
    const kind: TurnStageContextInput['generationType'] = generationType === 'continue' ? 'continue'
      : generationType === 'swipe' || generationType === 'regenerate' || generationType === 'roll' ? 'roll' : 'normal';
    const liveAudience = { perspective, effectiveMaxFloor, erasedFloors, perspectiveView: {
      events: visible.events, edges: visible.edges, sanitizedEntities: visible.entities, secretFloors,
      breakEvidence: covenantBreakEvidence(authorityGraph),
    } };
    const awaiting = (audience: Parameters<typeof projectVisibleCovenant>[1]) => projectedCovenants?.chatId === chatId
      && isCovenantStageEnabledForChat(settings.covenant, chatId)
      && [...projectedCovenants.covenants.values()].some(record =>
        projectVisibleCovenant(record, audience, hiddenFloors)?.lifecycle === 'awaiting_response');
    // A partially erased source can still have an independently authorized excerpt
    // delivered to the actor. Only local intent can use it, never a remote query.
    const fullyErased = new Set(erasedFloors);
    if (fullyErased.size) for (const spanId of maskResult.report.deliveredSpanIds) {
      const span = visible.spans.get(spanId);
      if (span) fullyErased.delete(span.floorId);
    }
    const recent = restricted ? sentFloorIds.filter(id => !secretFloors.has(id) && !fullyErased.has(id)) : sentFloorIds;
    const recentFloors = recent.slice(-3).filter(id => id !== queryFloorId);
    const latestAssistantId = [...recent].reverse().find(id => !chat[id].is_user);
    const initialQuery = override ?? texts.get(queryFloorId) ?? '';
    const initialIntent = classifyRecallIntent({ latestUserText: initialQuery,
      latestAssistantText: latestAssistantId === undefined ? '' : texts.get(latestAssistantId),
      recentTexts: recentFloors.map(id => texts.get(id)!).filter(Boolean), hasAwaitingCovenant: awaiting(liveAudience), graph: visible });
    const bound = initialIntent.timeConstraint?.asOfFloor ?? initialIntent.timeConstraint?.toFloor;
    const upperFloor = bound === undefined ? undefined : Math.min(bound, effectiveMaxFloor);
    const fromFloor = initialIntent.timeConstraint?.fromFloor;
    const authorityForCheck = upperFloor === undefined || effectiveMaxFloor < 0 ? authorityGraph
      : sliceProjectedGraphAsOfFloor(authorityGraph, upperFloor, { preserveDeletions: true });
    const local = authorityForCheck === authorityGraph ? projection
      : recallProjection(authorityForCheck, authorityForCheck, perspective, upperFloor, policy.recallScope, maskedSentExclusions);
    const localGraph = local.graph;
    if (authorityForCheck !== authorityGraph) projectedCovenants = covenantsFor(authorityForCheck);
    const turnContext = resolveTurnStageContext({ ...access, policy, erasedFloors, maskedSentExclusions, hiddenFloorIds: plan.hiddenFloorIds,
      generationType: kind, initialIntent, queryText: initialQuery, recentTexts: [] });
    const visibleFloor = (id: number) => !erasedFloors.has(id) && !hiddenFloors.has(id)
      && !local.secretFloors.has(id);
    const currentFloorDeliveries = covenantsFor(projected)?.deliveries.filter(item => item.floorId === effectiveMaxFloor);
    const projectedSimulation = authorityForCheck === state.projectedGraph ? state.projectedSimulation
      : session.simulationLedger && this.actions.projectWorld(authorityForCheck, session.simulationLedger);

    const inRange = (id: number) => (upperFloor === undefined || id <= upperFloor) && (fromFloor === undefined || id >= fromFloor);
    const allowed = (id: number) => {
      // A surviving excerpt may be delivered, but cannot stand in for a deleted turn in a remote query.
      if (!inRange(id) || !visibleFloor(id)) return false;
      const text = texts.get(id);
      if (!text) return false;
      const delta = active.get(id);
      if (!delta) return masking || !restricted;
      if (!isFloorDeltaValid(delta) || authorityForCheck.floorDeltaStatus.get(id) !== 'ok') return false;
      if (spanMasked(delta)) {
        // A partially witnessed assistant reply with an unassigned action is not a
        // reliable substitute for a user query. Explicit blocks are independently cut.
        return id !== queryFloorId || !!chat[id].is_user || stripped.has(id)
          || !delta.upsertEvents.some(event => !event.actorIds.length && !localGraph.events.has(event.id));
      }
      if (restricted && !(authorityForCheck === authorityGraph && checkedWholeFloors.has(id))
        && !wholeFloorVisible(authorityForCheck, perspective, delta, evidenceText(id, text), upperFloor)) return false;
      return !delta.upsertEvents.some(event => authorityForCheck.world?.retractions.has(event.id) || !localGraph.events.has(event.id));
    };
    const allowedFloors = new Set(sentFloorIds.filter(allowed));
    const queryText = override ?? (chat[queryFloorId]?.is_user || allowedFloors.has(queryFloorId) ? initialQuery : '');
    const recentTexts = recentFloors.filter(id => allowedFloors.has(id)).map(id => texts.get(id)!);
    if (queryText.trim()) recentTexts.push(queryText);
    const latestAssistantText = latestAssistantId !== undefined && allowedFloors.has(latestAssistantId) ? texts.get(latestAssistantId)! : '';
    // No raw host messages cross the stage boundary. A newly visible, unextracted reply counts as lag.
    turnContext.recentVisibleTurns = sentFloorIds.filter(id => !chat[id].is_system && visibleFloor(id) && inRange(id)
      && (allowedFloors.has(id) || !!texts.get(id) && authorityForCheck.floorDeltaStatus.get(id) !== 'ok'))
      .slice(-8).map(floorId => ({
        floorId, role: chat[floorId].is_user ? 'user' : 'assistant',
        text: allowedFloors.has(floorId) ? texts.get(floorId)! : '',
        extracted: authorityForCheck.floorDeltaStatus.get(floorId) === 'ok',
      }));
    const deltas = [...active.values()].filter(delta => inRange(delta.floorId) && (!restricted || allowedFloors.has(delta.floorId)))
      .map(delta => (restricted || erasedFloors.has(delta.floorId)) && delta.nextTurnHooks ? { ...delta, nextTurnHooks: undefined } : delta);
    // A historical cut has no indexed permissions for later floors. Never reclassify them as live dialogue in Pass 1.
    const actorMessages = requiresIsolatedGeneration(policy) ? sentMessages.map((message, i) => {
      const id = sentFloorIds[i], delta = active.get(id);
      // An erased source can be absent from the historical actor graph.
      if (erasedFloors.has(id)) return { mes: MASKED_FLOOR };
      if (!inRange(id)) return id === queryFloorId && message.is_user ? maskedMessages.get(id)! : { mes: MASKED_FLOOR };
      if (delta && !spanMasked(delta) && !delta.evidenceSpans.length) return maskedMessages.get(id)!;
      return message;
    }) : sentMessages;
    const branchSignature = projected === state.projectedGraph && plan.hiddenFloorIds === state.truncationPlan?.hiddenFloorIds
      ? session.branchSignature : branchSignatureFor(projected, new Set(plan.hiddenFloorIds));
    return { failClosedReason: undefined, chatId, branchSignature, planSignature: truncationSignatureFor(plan),
      graph, authorityGraph, authorityForCheck, localGraph, maskedSentExclusions, unionRestrictions: local.unionRestrictions, turnContext, initialIntent, projectedCovenants, projectedSimulation,
      currentFloorDeliveries, covenantResetEpoch: session.covenantResetEpoch, simResetEpoch: session.simResetEpoch,
      hasAwaitingCovenant: awaiting(turnContext), queryText, recentTexts, latestAssistantText, deltas, sanitized: queryText !== initialQuery,
      sentMessages: actorMessages, sentFloorIds, queryFloorId, cleanProse, maskedMessages, masking, floorIds, byFloor, erasedFloors, mappingWarnings, withheld, deliveredSpanIds: maskResult.report.deliveredSpanIds };
  }

  computeRollContextKey(turn: PreparedTurn, plan: TruncationPlan, settings: MemoGraphSettings): string {
    const { perspective, asOfFloor, effectiveMaxFloor } = turn.turnContext;
    // A background extraction of the reply being replaced must not change its input history.
    const active = new Map(turn.authorityGraph.activeFloorSwipes.map(path => [path.floorId, path.swipeId]));
    const deltas = this.session.deltas.filter(delta => delta.chatId === turn.chatId && delta.floorId <= effectiveMaxFloor
      && active.get(delta.floorId) === delta.swipeId && isFloorDeltaValid(delta));
    const historyKey = this.actions.computeDeltaOverrideContentKey(turn.chatId, this.actions.recallChapters(plan), deltas);
    const { rollRecallMode, queryRewritePresetId, decisionPresetId, ...retrieval } = settings.retrieval;
    const { rewritePreset, decisionPreset, embedding, rerankPreset } = retrievalPresets(settings);
    // A restriction can itself be hidden from the speaker while still blocking other evidence.
    const restrictions = perspective.mode === 'character' && {
      union: turn.unionRestrictions,
      exclusions: exclusionDigest(turn.maskedSentExclusions),
      edges: Object.fromEntries([...turn.authorityForCheck.edges].filter(([, edge]) =>
        ['KNOWS', 'UNAWARE_OF', 'CONCEALS', 'MISBELIEVES'].includes(edge.kind))),
      secretTerms: [...turn.turnContext.perspectiveView.secretTerms].sort(),
      secretFloors: [...turn.turnContext.perspectiveView.secretFloors].sort((a, b) => a - b),
    };
    return hashJson([
      ...(turn.reroll ? [turn.reroll.nonce] : []), turn.chatId, turn.planSignature, branchSignatureFor(turn.authorityGraph, new Set(plan.hiddenFloorIds)),
      historyKey, rollProjection(turn.graph), rollProjection(turn.localGraph), restrictions,
      turn.queryText, turn.latestAssistantText, turn.recentTexts, turn.hasAwaitingCovenant, turn.sanitized,
      perspective.mode, perspective.entityIds?.slice().sort(), this.session.state.draftedSpeakerName,
      turn.initialIntent.timeConstraint, asOfFloor, effectiveMaxFloor,
      settings.memoryProfile, settings.budget, settings.truncation, settings.compatibility.fenceWireForGuards, settings.compatibility.stripInvisibleChars,
      settings.covenant.epistemicGuardMode, settings.covenant.enabled, turn.turnContext.policy.policyRevision, turn.turnContext.policy.recallScope,
      settings.covenant.maskNearFloorExplicitTags, settings.covenant.maskNearFloorParentheticalThoughts,
      settings.covenant.dualPassIsolatedGeneration, settings.covenant.dualPassPresetId, settings.retrieval.mode, turn.deliveredSpanIds,
      rollLlmConfig(rewritePreset), rollLlmConfig(decisionPreset),
      rewritePreset || decisionPreset ? resolveEffectiveLlmGuard(settings.llmGuard).effective : undefined,
      settings.activeEmbeddingPresetId, embedding && [resolveApiEndpoint(embedding.baseUrl, { kind: 'embedding' }).url,
        embedding.model, embedding.dimensions, embedding.timeoutSec, embedding.excludedParams],
      settings.activeRerankPresetId, rerankPreset && [resolveApiEndpoint(rerankPreset.baseUrl, { kind: 'rerank' }).url,
        rerankPreset.model, rerankPreset.topN, rerankPreset.scoreThreshold, rerankPreset.timeoutSec, rerankPreset.excludedParams],
      retrieval, this.session.proseRulesKey(this.session.getEffectiveTagRules()),
    ]);
  }
}

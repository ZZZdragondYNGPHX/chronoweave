import type { ProjectedGraph } from '../types/graph';
import type { LlmApiPreset, MemoGraphSettings } from '../types/settings';
import { devLogger, redactText, type DevLogger } from './devLogger';
import { parseModelJson } from './extractor';
import type { LlmClient } from './llmClient';
import { type AccessPolicy, requiresIsolatedGeneration } from './epistemicPolicy';
import { containsSecretText, normalizeSecretText } from './epistemic';
import { isRestrictedSpan } from './cognitive/spanSplitter';
import type { ActorWorldView, WorldSnapshot } from './cognitive/worldModel';
import { formatRerollAnchorPrompt } from './sentinel';
import { buildSceneCompartments, renderCompartment } from './cognitiveStage';
import type { ChatMessage } from '../st/hostBridge';
import { maskChatCopy, MASKED_FLOOR, type MaskChatCopyInput, type TurnInput } from './chatCopyMasker';

const SYSTEM_PROMPT = `你是单角色视角隔离推演助手。你只代表当前指定角色，严格依据提供的 <shared_scene>、该角色的 <role> 个人认知仓与脱敏近期对话，构思该角色在本轮中允许公开呈现的外部反应。

规则：
1. 严禁虚构或引用未出现在当前上下文中的他人秘密、场外事件或他方内心。
2. 仅输出该角色对外可见的台词、动作、神态与态度，不要将不可公开的内心秘密直接泄露到公开提议中。
3. 直接输出单个合法 JSON 对象：{"actorId":"角色ID","publicDialogue":"本轮对外说出的关键台词或意图（可空）","publicAction":"本轮对外可见的动作与神态","stance":"本轮对外呈现的态度或情绪"}。`;

export function resolveDualPassPreset(settings: MemoGraphSettings) {
  const presetId = settings.covenant.dualPassPresetId ?? settings.activeExtractPresetId;
  return settings.llmPresets.find(preset => preset.id === presetId);
}

export interface IsolatedActorProposal {
  actorId: string;
  publicDialogue: string;
  publicAction: string;
  stance: string;
}

export interface DualPassInput extends TurnInput {
  sentMessages?: readonly ChatMessage[];
  sentFloorIds?: readonly number[];
  queryFloorId?: number;
  cleanProse?: MaskChatCopyInput['cleanProse'];
  world: WorldSnapshot;
  sharedView?: ActorWorldView;
  authorityGraph: ProjectedGraph;
  policy: AccessPolicy;
  llm: Pick<LlmClient, 'complete'>;
  preset?: LlmApiPreset | null;
  signal?: AbortSignal;
  reroll?: { actorId: string; positiveAnchors: string[] };
  withheld?: ReadonlySet<string>;
  logger?: DevLogger;
}

function parseProposal(raw: string, actorId: string, logger: DevLogger): IsolatedActorProposal {
  const value = parseModelJson(raw);
  if (value?.actorId !== actorId || typeof value.publicDialogue !== 'string'
    || typeof value.publicAction !== 'string' || typeof value.stance !== 'string') {
    throw new Error('角色 ' + actorId + ' 的公开提议身份或字段无效');
  }
  const strip = (text: string) => text.replace(/<\/?role\b[^>]*>/gi, '');
  const publicDialogue = strip(value.publicDialogue), publicAction = strip(value.publicAction), stance = strip(value.stance);
  if (publicDialogue !== value.publicDialogue || publicAction !== value.publicAction || stance !== value.stance) {
    logger.log('warn', 'stage', '已移除公开提议中的角色标签', { actorId });
  }
  return { actorId, publicDialogue, publicAction, stance };
}

function actorDialogue(input: DualPassInput, actorId: string) {
  const { sentMessages, sentFloorIds, sanitizedRecentTexts, sanitizedQueryText } = input;
  const chatCopy = sentMessages ?? [
    ...sanitizedRecentTexts.slice(0, sanitizedQueryText ? -1 : undefined).map(mes => ({ mes })),
    { mes: sanitizedQueryText, is_user: true },
  ];
  const floorIds = sentFloorIds ?? chatCopy.map((_, index) => index);
  const queryFloorId = input.queryFloorId ?? floorIds.at(-1);
  const { maskedMessages } = maskChatCopy({
    chatCopy, floorIds, queryFloorId, cleanProse: input.cleanProse,
    world: sentMessages ? input.world : undefined, authorityGraph: sentMessages ? input.authorityGraph : undefined,
    policy: { ...input.policy, mode: 'strict_speaker', audienceEntityIds: [actorId], speakerEntityId: actorId,
      perspective: { mode: 'character', entityIds: [actorId] }, onstageNpcIds: [actorId],
      maskNearFloorExplicitTags: true, dualPassEnabled: false },
  });
  const recentTexts: string[] = [];
  let queryText = '';
  for (const [i, { mes }] of maskedMessages.entries()) {
    if (mes === MASKED_FLOOR) continue;
    const text = input.cleanProse?.(mes).cleanedProse ?? mes;
    if (floorIds[i] === queryFloorId) queryText = text;
    else if (text.trim()) recentTexts.push(text);
  }
  return { recentTexts, queryText };
}

export async function runDualPassIsolatedGeneration(input: DualPassInput) {
  const { policy, world, authorityGraph, llm, preset, signal } = input;
  const proposals: IsolatedActorProposal[] = [];
  if (!requiresIsolatedGeneration(policy)) {
    return { proposals, promptText: '' };
  }
  signal?.throwIfAborted();
  if (policy.failClosedReason || world.chatId !== authorityGraph.chatId || new Set(policy.onstageNpcIds).size < 2
    || policy.onstageNpcIds.some(id => !policy.audienceEntityIds.includes(id) || world.entities.get(id)?.kind !== 'character')) {
    throw new Error('分角色独立生成缺少有效的角色授权');
  }
  if (!preset) throw new Error('分角色独立生成需要有效的副模型预设或抽取预设');
  const privateTexts = new Set([...world.spans.values()].filter(isRestrictedSpan).map(span => span.text.trim()).filter(Boolean));
  const { shared, roles } = buildSceneCompartments(world, authorityGraph, policy.onstageNpcIds, privateTexts, [], input.sharedView);
  if (input.reroll) {
    const role = roles.get(input.reroll.actorId);
    if (!role) throw new Error('分角色独立生成缺少有效的角色授权');
    role.lines.unshift(formatRerollAnchorPrompt(input.reroll.positiveAnchors));
    for (const anchor of input.reroll.positiveAnchors) privateTexts.add(anchor);
    privateTexts.add('@REROLL_ANCHORS');
  }
  const logger = input.logger ?? devLogger;
  const withheld = new Set([...privateTexts, ...(input.withheld ?? [])]
    .map(normalizeSecretText).filter(text => Array.from(text).length >= 12));
  for (const [actorId, role] of roles) {
    signal?.throwIfAborted();
    const content = [renderCompartment(shared), renderCompartment(role), JSON.stringify(actorDialogue(input, actorId))].join('\n');
    const raw = await llm.complete(preset, [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content }], signal);
    signal?.throwIfAborted();
    let proposal;
    try { proposal = parseProposal(raw, actorId, logger); }
    catch (error) {
      logger.log('error', 'stage', '角色公开提议 JSON 校验失败', { actorId, error,
        rawOutput: Array.from(redactText(raw)).slice(0, 6000).join('') });
      throw error;
    }
    const publicText = [proposal.publicAction, proposal.publicDialogue, proposal.stance].join('\n');
    if (containsSecretText(withheld, publicText)) {
      throw new Error('角色 ' + actorId + ' 的公开提议包含私人认知内容');
    }
    proposals.push(proposal);
  }
  const promptText = ['@ISOLATED_ACTOR_PROPOSALS',
    '以下为各在场角色在各自独立视野下生成的公开行为提议，请在不突破各角色视野的前提下自然织合为本轮叙事：',
    ...proposals.map(proposal => JSON.stringify(proposal))].join('\n');
  return { proposals, promptText };
}

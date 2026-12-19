import { resolveRetrievalNetworkPolicy } from '../../core/memoryMode';
import type { EmbeddingApiPreset, LlmApiPreset, MemoGraphSettings, RerankApiPreset, TagCleanPreset } from '../../types/settings';
import { createDefaultSettings, normalizeMemoryProfile, normalizeTruncationSettings, normalizeCovenantStageSettings, normalizeSentinelSettings, normalizeQuickButtons, normalizeSimulationSettings, normalizeTriggerSettings } from '../../types/settings';
import {
  detectInkframePeer, fromSharedTagCleanRules, isTagCleanSyncSource, readInkframeFallbackRules,
  resolveSceneWeavePeer, toSharedTagCleanRules, writeInkframeFallbackRules,
  type TagCleanBridgeScopes, type TagCleanExportOptions, type TagCleanSyncPayload,
} from '../../core/tagCleanSync';
import { canonicalJson } from '../../core/hash';
import { normalizeLlmGuardConfig } from '../../core/llmGuard';
import { registerSecrets } from '../../core/devLogger';
import { HostBridge } from '../../st/hostBridge';
import { coreChatLength, hasActiveLegacyTruncationRegex, syncManagedTruncationRegex, disableManagedTruncationRegex } from '../../st/truncator';
import { type RuntimeSession, type RuntimeActions } from './runtimeSession';

function runtimeSettingsKey(settings: MemoGraphSettings) {
  const { quickButtons, theme, developer, retrieval: { rollRecallMode, ...retrieval }, ...runtime } = settings;
  return canonicalJson({ ...runtime, retrieval });
}

function normalizeCompaction(value?: Partial<MemoGraphSettings['compaction']>): MemoGraphSettings['compaction'] {
  const settings = { ...createDefaultSettings().compaction, ...value };
  if (typeof settings.autoChapterEnabled !== 'boolean' || !Number.isInteger(settings.autoChapterInterval) || settings.autoChapterInterval < 5 || settings.autoChapterInterval > 500) throw new Error('自动章节间隔必须是 5..500 的整数');
  if (!Number.isInteger(settings.spanVectorKeepRecentFloors) || settings.spanVectorKeepRecentFloors < 0) throw new Error('切片向量保留楼层必须为非负整数');
  return settings;
}

function normalizeRetrieval(value?: Partial<MemoGraphSettings['retrieval']>): MemoGraphSettings['retrieval'] {
  const settings = { ...createDefaultSettings().retrieval, ...value };
  const mode = settings.mode;
  return { ...(mode === 'local_only' || mode === 'hybrid_recall' || mode === 'semantic_curated' || mode === 'custom' ? { mode } : {}),
    rollRecallMode: settings.rollRecallMode === 'reuse' || settings.rollRecallMode === 'ask' ? settings.rollRecallMode : 'rerun',
    queryRewriteEnabled: settings.queryRewriteEnabled === true, queryRewritePresetId: typeof settings.queryRewritePresetId === 'string' && settings.queryRewritePresetId ? settings.queryRewritePresetId : null, decisionEnabled: settings.decisionEnabled === true,
    decisionPresetId: typeof settings.decisionPresetId === 'string' && settings.decisionPresetId ? settings.decisionPresetId : null,
    decisionMaxCandidates: Number.isFinite(settings.decisionMaxCandidates) ? Math.max(10, Math.min(48, Math.floor(settings.decisionMaxCandidates))) : 30,
    decisionAllowSkipRecall: settings.decisionAllowSkipRecall === true };
}

export function loadSettings(host: HostBridge): MemoGraphSettings {
  const defaults = createDefaultSettings();
  const saved = host.extensionSettings.chronoweave as Partial<MemoGraphSettings> | undefined;
  const settings = { ...defaults, ...saved,
    sentinel: normalizeSentinelSettings(saved?.sentinel),
    covenant: normalizeCovenantStageSettings(saved?.covenant),
    simulation: normalizeSimulationSettings(saved?.simulation),
    quickButtons: normalizeQuickButtons(saved?.quickButtons),
    llmGuard: normalizeLlmGuardConfig(saved?.llmGuard),
    compaction: normalizeCompaction(saved?.compaction),
    rerankPresets: saved?.rerankPresets ?? [],
    tagCleanPresets: Array.isArray(saved?.tagCleanPresets) ? saved.tagCleanPresets : [],
    activeRerankPresetId: (saved?.retrieval as { rerankEnabled?: unknown } | undefined)?.rerankEnabled === false ? null : saved?.activeRerankPresetId ?? null,
    retrieval: normalizeRetrieval(saved?.retrieval),
    memoryProfile: normalizeMemoryProfile(saved?.memoryProfile),
    truncation: normalizeTruncationSettings(saved?.truncation),
    budget: { ...defaults.budget, ...saved?.budget },
    trigger: normalizeTriggerSettings(saved?.trigger),
    developer: { ...defaults.developer, ...saved?.developer },
    compatibility: { ...defaults.compatibility, ...saved?.compatibility },
  };
  return settings;
}

export function registerPresetSecrets(settings: MemoGraphSettings): void { registerSecrets([...settings.llmPresets, ...settings.embeddingPresets, ...settings.rerankPresets].map(preset => preset.apiKey)); }

export function retrievalPresets(settings: MemoGraphSettings) {
  const { retrieval, activeExtractPresetId } = settings;
  const network = resolveRetrievalNetworkPolicy(settings);
  const llm = (id: string | null) => settings.llmPresets.find(preset => preset.id === (id ?? activeExtractPresetId));
  return {
    rewritePreset: network.allowQueryRewrite ? llm(retrieval.queryRewritePresetId) : undefined,
    decisionPreset: network.allowDecision ? llm(retrieval.decisionPresetId) : undefined,
    embedding: network.allowQueryEmbedding ? settings.embeddingPresets.find(preset => preset.id === settings.activeEmbeddingPresetId) : undefined,
    rerankPreset: network.allowRerank ? settings.rerankPresets.find(preset => preset.id === settings.activeRerankPresetId) : undefined,
  };
}

export class SettingsService {
  constructor(
    private readonly session: RuntimeSession,
    private readonly actions: Pick<RuntimeActions,
      'cancelActiveJobs' | 'cancelAllRecalls' | 'cancelChapterCompaction' | 'cancelSimulationJob' | 'refresh'>,
  ) {}

  async updateSettings(updater: (prev: MemoGraphSettings) => MemoGraphSettings): Promise<void> {
    const updated = updater(structuredClone(this.session.state.settings));
    const defaults = createDefaultSettings();
    const settings = { ...updated,
      sentinel: normalizeSentinelSettings(updated.sentinel),
      memoryProfile: normalizeMemoryProfile(updated.memoryProfile),
      truncation: normalizeTruncationSettings(updated.truncation),
      covenant: normalizeCovenantStageSettings(updated.covenant),
      simulation: normalizeSimulationSettings(updated.simulation),
      quickButtons: normalizeQuickButtons(updated.quickButtons),
      llmGuard: normalizeLlmGuardConfig(updated.llmGuard),
      compaction: normalizeCompaction(updated.compaction),
      rerankPresets: updated.rerankPresets ?? [],
      tagCleanPresets: Array.isArray(updated.tagCleanPresets) ? updated.tagCleanPresets : [],
      retrieval: normalizeRetrieval(updated.retrieval),
      trigger: normalizeTriggerSettings(updated.trigger),
      developer: { ...defaults.developer, ...updated.developer },
      compatibility: { ...defaults.compatibility, ...updated.compatibility },
    };
    registerPresetSecrets(settings);
    const { keepRecentFloors, maxSentTokens = defaults.truncation.maxSentTokens } = updated.truncation;
    for (const value of [updated.budget.totalTokens, keepRecentFloors, maxSentTokens]) {
      if (!Number.isFinite(value) || value < 0) throw new Error('Token 预算和保留楼层必须为非负数');
    }
    for (const preset of settings.rerankPresets) if (!Number.isFinite(preset.topN) || preset.topN < 1 || !Number.isFinite(preset.scoreThreshold) || preset.scoreThreshold < 0 || preset.scoreThreshold > 1) throw new Error('Rerank topN 必须 >= 1，scoreThreshold 必须在 0..1 之间');
    const runtimeChanged = runtimeSettingsKey(settings) !== runtimeSettingsKey(this.session.state.settings);
    // An unchanged update also serves as an explicit host refresh.
    if (!runtimeChanged && canonicalJson(settings) !== canonicalJson(this.session.state.settings)) {
      const startDebugging = settings.developer.debugLogging && !this.session.state.settings.developer.debugLogging;
      this.session.persistLightSettings(settings);
      // Surface current storage errors in newly enabled logs without interrupting a generation.
      if (startDebugging && !this.session.activeGeneration) await this.actions.refresh();
      return;
    }
    if (runtimeChanged) this.session.lockedGenerationTruncation = undefined;
    this.actions.cancelChapterCompaction(); this.actions.cancelActiveJobs(); this.actions.cancelSimulationJob(); this.actions.cancelAllRecalls(); this.session.historicalGraphCache.clear();
    if (!settings.compaction.autoChapterEnabled) this.session.pendingAutoChapterCheck = false;
    this.session.sentinel.settingsChanged(settings);
    this.session.host.extensionSettings.chronoweave = settings;
    this.session.host.saveSettings();
    this.session.clearStagePrompt();
    this.session.host.setMemoryPrompt('', settings);
    this.session.setState({ settings, lastRecall: null });
    this.session.logger.configure(settings.developer);
    await this.syncTruncationRegexNow(); await this.actions.refresh();
  }
  saveLlmPreset(preset: LlmApiPreset): Promise<void> { return this.updateSettings(settings => ({ ...settings, llmPresets: [...settings.llmPresets.filter(p => p.id !== preset.id), preset] })); }
  deleteLlmPreset(presetId: string): Promise<void> {
    const clear = (id: string | null) => id === presetId ? null : id;
    return this.updateSettings(settings => ({
      ...settings, llmPresets: settings.llmPresets.filter(preset => preset.id !== presetId),
      activeExtractPresetId: clear(settings.activeExtractPresetId),
      sentinel: { ...settings.sentinel, tier2PresetId: clear(settings.sentinel.tier2PresetId),
        auditAssistantPresetId: clear(settings.sentinel.auditAssistantPresetId) },
      simulation: { ...settings.simulation, presetId: clear(settings.simulation.presetId) },
      covenant: { ...settings.covenant, dualPassPresetId: clear(settings.covenant.dualPassPresetId) },
      retrieval: { ...settings.retrieval, decisionPresetId: clear(settings.retrieval.decisionPresetId),
        queryRewritePresetId: clear(settings.retrieval.queryRewritePresetId) },
    }));
  }
  saveEmbeddingPreset(preset: EmbeddingApiPreset): Promise<void> { return this.updateSettings(settings => ({ ...settings, embeddingPresets: [...settings.embeddingPresets.filter(p => p.id !== preset.id), preset] })); }
  deleteEmbeddingPreset(presetId: string): Promise<void> { return this.updateSettings(settings => ({ ...settings, embeddingPresets: settings.embeddingPresets.filter(p => p.id !== presetId), activeEmbeddingPresetId: settings.activeEmbeddingPresetId === presetId ? null : settings.activeEmbeddingPresetId })); }
  fetchModelsForLlmPreset(preset: LlmApiPreset): Promise<string[]> { return this.session.llm.fetchModels(preset); }
  fetchModelsForEmbeddingPreset(preset: EmbeddingApiPreset): Promise<string[]> { return this.session.embeddings.fetchModels(preset); }
  testLlmPreset(preset: LlmApiPreset, options?: { useGuard?: boolean }) { return this.session.llm.testPreset(preset, options); }
  testEmbeddingPreset(preset: EmbeddingApiPreset) { return this.session.embeddings.testPreset(preset); }
  saveRerankPreset(preset: RerankApiPreset): Promise<void> { return this.updateSettings(settings => ({ ...settings, rerankPresets: [...settings.rerankPresets.filter(p => p.id !== preset.id), preset] })); }
  deleteRerankPreset(presetId: string): Promise<void> { return this.updateSettings(settings => ({ ...settings, rerankPresets: settings.rerankPresets.filter(p => p.id !== presetId), activeRerankPresetId: settings.activeRerankPresetId === presetId ? null : settings.activeRerankPresetId })); }
  fetchModelsForRerankPreset(preset: RerankApiPreset): Promise<string[]> { return this.session.rerank.fetchModels(preset); }
  testRerankPreset(preset: RerankApiPreset) { return this.session.rerank.testPreset(preset); }
  listStConnectionProfiles() { return this.session.host.listProfiles(); }
  async applyTagCleanPreset(preset: TagCleanPreset, scope: 'global' | 'character' = 'global'): Promise<void> {
    const characterKey = scope === 'character' ? this.session.host.characterKey : null;
    const rules = structuredClone(preset.rules);
    await this.updateSettings(settings => ({
      ...settings,
      ...(characterKey
        ? { characterRuleOverrides: { ...settings.characterRuleOverrides, [characterKey]: rules } }
        : { tagRules: rules, compatibility: { ...settings.compatibility, stripInvisibleChars: preset.stripInvisibleChars } }),
    }));
  }
  saveTagCleanPreset(preset: TagCleanPreset): Promise<void> {
    const saved = { ...structuredClone(preset), builtIn: false };
    return this.persistTagCleanPresets([...this.session.state.settings.tagCleanPresets.filter(value => value.id !== saved.id), saved]);
  }
  deleteTagCleanPreset(presetId: string): Promise<void> {
    return this.persistTagCleanPresets(this.session.state.settings.tagCleanPresets.filter(preset => preset.id !== presetId));
  }
  private async persistTagCleanPresets(presets: TagCleanPreset[]): Promise<void> {
    const nextSettings = structuredClone(this.session.state.settings);
    nextSettings.tagCleanPresets = structuredClone(presets);
    this.session.host.extensionSettings.chronoweave = nextSettings;
    this.session.host.saveSettings();
    this.session.setState({ settings: nextSettings });
  }
  getInkframeTagCleanSyncStatus(): { available: boolean; mode: 'bridge' | 'settings' | 'none' } {
    return detectInkframePeer(this.session.host.extensionSettings);
  }
  exportTagCleanRules(scopeOrOptions?: TagCleanExportOptions | 'global' | 'character'): TagCleanSyncPayload {
    const options = typeof scopeOrOptions === 'string' ? { scope: scopeOrOptions } : scopeOrOptions;
    const scope = options?.scope ?? 'effective';
    const { tagRules, characterRuleOverrides, compatibility } = this.session.state.settings;
    const payload = {
      version: 1, source: 'chronoweave', updatedAt: Date.now(), stripInvisibleChars: compatibility.stripInvisibleChars,
    } as const;
    if (scope !== 'global') {
      const requestedKey = scope === 'character' ? options?.characterKey : undefined;
      const characterKey = requestedKey ?? this.session.host.characterKey;
      if (characterKey && Array.isArray(characterRuleOverrides[characterKey])) {
        return { ...payload, scope: 'character', characterKey, rules: toSharedTagCleanRules(characterRuleOverrides[characterKey]) };
      }
      if (requestedKey !== undefined) throw new Error('未找到该角色的 ChronoWeave 覆盖规则');
    }
    return { ...payload, scope: 'global', rules: toSharedTagCleanRules(tagRules) };
  }
  listTagCleanScopes(): TagCleanBridgeScopes {
    const activeCharacterKey = this.session.host.characterKey ?? null;
    const { tagRules, characterRuleOverrides } = this.session.state.settings;
    return {
      activeCharacterKey,
      hasActiveOverride: Boolean(activeCharacterKey && Array.isArray(characterRuleOverrides[activeCharacterKey])),
      globalCount: tagRules.length,
      overrides: Object.entries(characterRuleOverrides)
        .filter(([, list]) => Array.isArray(list))
        .map(([key, list]) => ({ key, count: list.length })),
    };
  }
  async importTagCleanRules(payload: TagCleanSyncPayload, scope: 'global' | 'character'): Promise<number> {
    if (payload?.version !== 1 || !isTagCleanSyncSource(payload.source) || typeof payload.updatedAt !== 'number' || !Number.isFinite(payload.updatedAt) || !Array.isArray(payload.rules) || typeof payload.stripInvisibleChars !== 'boolean') throw new Error('不支持的标签清洗同步数据');
    const characterKey = scope === 'character' ? this.session.host.characterKey : null;
    const existingRules = characterKey ? this.session.getEffectiveTagRules() : this.session.state.settings.tagRules;
    const rules = fromSharedTagCleanRules(payload.rules, existingRules);
    const name = payload.source === 'veriweave' ? 'VeriWeave 同步' : 'SceneWeave 同步';
    await this.applyTagCleanPreset({ id: 'sync', name, stripInvisibleChars: payload.stripInvisibleChars, rules }, scope);
    return rules.length;
  }
  async pullTagCleanRulesFromInkframe(scope: 'global' | 'character' = 'global'): Promise<{ count: number; mode: 'bridge' | 'settings' }> {
    const { mode, peer } = resolveSceneWeavePeer(this.session.host.extensionSettings);
    if (mode === 'none') throw new Error('未检测到 SceneWeave，请先启用 SceneWeave');
    const payload = mode === 'bridge' ? peer.exportRules() : readInkframeFallbackRules(this.session.host.extensionSettings);
    if (!payload) throw new Error('SceneWeave 尚无可同步的标签清洗规则');
    const count = await this.importTagCleanRules(payload, scope);
    this.session.toast('success', `已从 SceneWeave 同步 ${count} 条标签清洗规则`);
    return { count, mode };
  }
  async pushTagCleanRulesToInkframe(scope: 'global' | 'character' = 'global'): Promise<{ count: number; mode: 'bridge' | 'settings' }> {
    const { mode, peer } = resolveSceneWeavePeer(this.session.host.extensionSettings);
    if (mode === 'none') throw new Error('未检测到 SceneWeave，请先启用 SceneWeave');
    const payload = this.exportTagCleanRules(scope);
    const count = mode === 'bridge'
      ? (await peer.importRules(payload)).count
      : writeInkframeFallbackRules(this.session.host.extensionSettings, payload);
    if (mode === 'settings') this.session.host.saveSettings();
    this.session.toast('success', `已向 SceneWeave 同步 ${count} 条标签清洗规则`);
    return { count, mode };
  }
  recheckLegacyRegexConflict(): boolean {
    const legacyRegexConflict = hasActiveLegacyTruncationRegex(this.session.host);
    if (legacyRegexConflict !== this.session.state.legacyRegexConflict) this.session.setState({ legacyRegexConflict });
    return legacyRegexConflict;
  }
  warnIfLegacyRegexActive(): void {
    if (!this.recheckLegacyRegexConflict() || this.session.warnedLegacyRegex) return;
    this.session.warnedLegacyRegex = true;
    const message = '检测到旧版 MemoGraph 截断正则仍在启用，可能与 ChronoWeave 新版截断冲突，请在 SillyTavern 正则扩展中手动停用或删除旧规则。';
    this.session.logger.log('warn', 'truncator', message);
    this.session.toast('warning', message);
  }
  syncTruncationRegex(options: { generationType?: string; enable?: boolean; extractedFloorIds?: ReadonlySet<number> } = {}): void {
    this.warnIfLegacyRegexActive();
    const { chat, chatId } = this.session.host;
    const { settings } = this.session.state;
    const inActiveGeneration = !!chatId && this.session.generationSession?.chatId === chatId;
    const generationType = inActiveGeneration ? this.session.effectiveGenerationType(chatId) : options.generationType;
    const lock = inActiveGeneration ? this.session.matchingGenerationLock(chat, generationType) : undefined;
    const truncation = lock ? {
      generationType: lock.generationType, toolsSupported: this.session.host.toolCallingSupported,
      lockedKeepCount: lock.effectiveKeep, lockedPreserveOpening: lock.preserveOpening,
    } : { generationType, ...this.session.baseTruncationOptions(chat, options.extractedFloorIds) };
    const { effectiveKeep, preserveOpening } = syncManagedTruncationRegex(this.session.host, settings, chat, {
      ...truncation, enable: options.enable, logger: this.session.logger,
    });
    if (!lock && inActiveGeneration && settings.truncation.mode === 'regex') {
      this.session.lockedGenerationTruncation = {
        chatId, generationType, effectiveKeep, preserveOpening, coreLength: coreChatLength(chat, truncation.toolsSupported),
      };
    }
  }
  async syncTruncationRegexNow(): Promise<void> {
    if (this.session.disposed) { disableManagedTruncationRegex(this.session.host); return; }
    this.syncTruncationRegex({ enable: true });
  }
}

import { parseExportBundle } from '../../core/storage';
import { type SeasonExportScope, buildSeasonHandoverMarkdown, buildSeasonWorldInfoJson } from '../../core/seasonExport';
import { type RuntimeSession, type RuntimeActions } from './runtimeSession';

export class BackupService {
  constructor(
    private readonly session: RuntimeSession,
    private readonly actions: Pick<RuntimeActions,
      'cancelActiveJobs' | 'cancelAllRecalls' | 'cancelChapterCompaction' | 'cancelOverrideWrites'
      | 'cancelSimulationJob' | 'clearSwipeDeletes' | 'refresh'>,
  ) {}

  async exportChatMemoryJson(options?: { includeEmbeddings?: boolean }): Promise<string> { await this.session.ready; await this.session.host.ensureAccountResolved(); if (!this.session.host.chatId) throw new Error(this.session.host.accountError ?? '尚未选择聊天'); return options === undefined ? this.session.storage.exportJson(this.session.host.chatId) : this.session.storage.exportJson(this.session.host.chatId, options); }
  async exportSeasonHandover(format: 'markdown' | 'world_info', request?: { scope?: SeasonExportScope; actorId?: string }): Promise<string> {
    const identity = this.session.captureChatIdentity(), initialAccountId = this.session.host.accountId;
    const checkIdentity = () => {
      if ((initialAccountId !== null && initialAccountId !== this.session.host.accountId) || !this.session.isChatIdentityCurrent(identity)) throw new Error('聊天或账号已切换，导出已取消');
    };
    await this.session.ready;
    checkIdentity();
    await this.session.host.ensureAccountResolved();
    checkIdentity();
    const resolvedChatId = this.session.host.chatId, resolvedAccountId = this.session.host.accountId;
    if (!resolvedChatId) throw new Error(this.session.host.accountError ?? '尚未选择聊天');
    await this.actions.refresh();
    const graph = this.session.state.projectedGraph;
    if ((initialAccountId !== null && initialAccountId !== this.session.host.accountId) || this.session.host.accountId !== resolvedAccountId || !this.session.isChatIdentityCurrent(identity) || this.session.host.chatId !== resolvedChatId || !graph || graph.chatId !== resolvedChatId || this.session.loadedChatId !== resolvedChatId) throw new Error('聊天尚未加载完成或已切换，拒绝导出继承包');
    const options = { scope: request?.scope ?? 'public', actorId: request?.actorId, characterName: this.session.state.characterName, covenants: [...this.session.state.projectedCovenants?.covenants.values() ?? []] };
    if (format === 'markdown') return buildSeasonHandoverMarkdown(graph, this.session.state.chapters, options);
    if (format === 'world_info') return buildSeasonWorldInfoJson(graph, this.session.state.chapters, options);
    throw new Error('不支持的继承包格式');
  }
  async importChatMemoryJson(jsonText: string, options?: { expectedChatId?: string }): Promise<void> {
    const identity = this.session.captureChatIdentity(), initialAccountId = this.session.host.accountId;
    let targetChatId = options?.expectedChatId ?? identity.chatId, targetAccountId = initialAccountId;
    const checkIdentity = () => {
      if (this.session.disposed || targetAccountId !== null && targetAccountId !== this.session.host.accountId
        || targetChatId !== null && targetChatId !== this.session.host.chatId || identity.characterKey !== this.session.host.characterKey
        || !this.session.isChatIdentityCurrent(identity)) throw new Error('聊天或账号已切换，导入已取消');
    };
    if (options?.expectedChatId && options.expectedChatId !== identity.chatId) throw new Error('聊天或账号已切换，导入已取消');
    if (!identity.rawChatId || !identity.firstMessage) throw new Error(this.session.host.accountError ?? '尚未选择聊天');
    let validated = false;
    if (targetChatId) {
      parseExportBundle(jsonText);
      validated = true;
      this.actions.cancelOverrideWrites();
      this.actions.cancelSimulationJob();
    }
    await this.session.ready;
    checkIdentity();
    targetChatId ??= this.session.host.chatId; targetAccountId ??= this.session.host.accountId;
    await this.session.host.ensureAccountResolved();
    checkIdentity();
    targetChatId ??= this.session.host.chatId; targetAccountId ??= this.session.host.accountId;
    if (!targetChatId) throw new Error(this.session.host.accountError ?? '尚未选择聊天');
    if (!validated) parseExportBundle(jsonText);
    this.session.sentinel.reset();
    this.actions.cancelOverrideWrites();
    this.actions.cancelChapterCompaction(); this.actions.cancelActiveJobs(); this.actions.cancelSimulationJob(); this.actions.cancelAllRecalls(); this.session.historicalGraphCache.clear();
    this.session.lastGenerationRecall = null;
    this.session.clearStagePrompt(); this.session.host.setMemoryPrompt('', this.session.state.settings); this.session.setState({ lastRecall: null });
    await this.session.storage.importJson(jsonText, targetChatId);
    this.actions.clearSwipeDeletes(targetChatId);
    this.session.simRevision++;
    checkIdentity();
    await this.actions.refresh();
    checkIdentity();
    this.session.toast('success', '聊天记忆已导入');
  }
  async clearLocalChunkCache(): Promise<void> {
    await this.session.storage.clearChunkCache();
    if (!this.session.disposed) this.session.toast('success', '已清理本地分片缓存');
  }
}

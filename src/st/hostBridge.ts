import type { MemoGraphSettings } from '../types/settings';
import type { StProfileOption } from '../types/runtime';
import { devLogger } from '../core/devLogger';

export interface ChatMessage {
  mes: string;
  name?: string;
  is_user?: boolean;
  is_system?: boolean;
  swipe_id?: number;
  swipes?: string[];
  variables?: unknown;
  extra?: Record<string, unknown>;
  [key: string]: unknown;
}
export interface EventSource {
  on(event: string, callback: (...args: unknown[]) => void): void;
  off?(event: string, callback: (...args: unknown[]) => void): void;
  removeListener?(event: string, callback: (...args: unknown[]) => void): void;
}
export interface ConnectionService {
  sendRequest(profileId: string, prompt: Array<{ role: string; content: string }>, maxTokens: number, options: Record<string, unknown>, overridePayload: Record<string, unknown>): Promise<unknown>;
  getSupportedProfiles?(): StProfileOption[];
}
export interface StContext {
  chat?: ChatMessage[];
  name1?: string;
  chatMetadata?: Record<string, unknown>;
  extensionSettings?: Record<string, unknown> & { chronoweave?: MemoGraphSettings };
  eventSource?: EventSource;
  eventTypes?: Record<string, string>;
  setExtensionPrompt?: (key: string, text: string, position: number, depth: number, scan?: boolean, role?: number) => void;
  saveMetadata?: () => Promise<void> | void;
  saveSettingsDebounced?: () => void;
  characters?: Array<{ name?: string; avatar?: string; chat?: string }>;
  characterId?: number;
  groupId?: string;
  chatId?: string;
  getCurrentChatId?: () => string;
  getRequestHeaders?: () => Record<string, string>;
  ConnectionManagerRequestService?: ConnectionService;
  SlashCommandParser?: { addCommandObject(command: unknown): void; commands?: Record<string, unknown> };
  currentUser?: { handle?: string } | null;
  accountsEnabled?: boolean;
  isToolCallingSupported?: () => boolean;
  ToolManager?: { isToolCallingSupported?: () => boolean };
  userDirectory?: string;
  getTokenCountAsync?: (text: string, padding?: number) => Promise<number>;
  SlashCommand?: { fromProps(props: Record<string, unknown>): unknown };
  registerSlashCommand?: (name: string, callback: (...args: unknown[]) => unknown, aliases: string[], help: string) => void;
  executeSlashCommandsWithOptions?: (command: string) => Promise<unknown>;
  extension_prompt_types?: Record<string, number>;
  extension_prompt_roles?: Record<string, number>;
}
export function getHostContext(): StContext | null {
  const host = (globalThis as typeof globalThis & { SillyTavern?: { getContext?: () => StContext } }).SillyTavern;
  if (!host?.getContext) return null;
  try { return host.getContext() ?? null; }
  catch (error) { devLogger.log('warn', 'host', '无法读取宿主上下文', error); return null; }
}

const simulationPromptContexts = new WeakSet<object>();
const stagePromptContexts = new WeakSet<object>();

function promptHostTokens(context: StContext): object[] {
  return [context.setExtensionPrompt, context.extensionSettings, context].filter(
    (token): token is object => (typeof token === 'object' || typeof token === 'function') && token !== null,
  );
}

export class HostBridge {
  private readonly standaloneSettings: Record<string, unknown> = {};
  private accountModule?: { currentUser?: { handle?: string } | null; accountsEnabled?: boolean };
  private accountResolution?: Promise<void>;
  private accountResolved = false;
  private scriptHeadersLoad?: Promise<void>;
  private scriptGetRequestHeaders?: () => Record<string, string>;
  ensureAccountResolved(): Promise<void> {
    return this.accountResolution ??= this.initializeAccount();
  }
  async initializeAccount(): Promise<void> {
    // ST 1.19.1 exposes currentUser through user.js, rather than every getContext build.
    if (this.getContext() && !this.getContext()?.currentUser?.handle?.trim() && typeof window !== 'undefined') {
      const path = '/scripts/user.js';
      this.accountModule = await import(/* @vite-ignore */ path) as { currentUser?: { handle?: string } | null; accountsEnabled?: boolean };
    }
    this.accountResolved = true;
  }
  get accountsEnabled(): boolean {
    const logout = typeof document === 'undefined' ? null : document.querySelector<HTMLElement>('#logout_button');
    return this.getContext()?.accountsEnabled === true || this.accountModule?.accountsEnabled === true || !!(logout && !logout.hidden && logout.style.display !== 'none' && logout.getClientRects().length);
  }
  get accountId(): string | null {
    const context = this.getContext();
    const user = this.accountModule ? this.accountModule.currentUser : context?.currentUser;
    if (typeof user?.handle === 'string' && user.handle.trim()) return user.handle.trim();
    if (this.accountsEnabled) return null;
    if (context && !this.accountResolved && (this.accountResolution || typeof window !== 'undefined')) return null;
    return typeof context?.userDirectory === 'string' && context.userDirectory.trim() ? context.userDirectory.trim() : 'default';
  }
  get accountHandle(): string | null { return this.accountId; }
  get accountError(): string | null { return this.accountsEnabled && !this.accountId ? '多账号身份未就绪，已暂停读写以防跨账号串数据' : null; }
  getContext(): StContext | null { return getHostContext(); }
  get hasStHost(): boolean { return Boolean(this.getContext()); }
  async getRequestHeaders(): Promise<Record<string, string>> {
    const ctx = this.getContext();
    if (typeof ctx?.getRequestHeaders === 'function') {
      return { ...ctx.getRequestHeaders() };
    }
    if (!ctx) return {};
    if (!this.scriptHeadersLoad) {
      this.scriptHeadersLoad = (async () => {
        if (typeof window === 'undefined') return;
        try {
          const path = '/script.js';
          const mod = await import(/* @vite-ignore */ path) as { getRequestHeaders?: () => Record<string, string> };
          if (typeof mod.getRequestHeaders === 'function') {
            this.scriptGetRequestHeaders = mod.getRequestHeaders;
          }
        } catch (error) {
          devLogger.log('warn', 'host', '无法从 /script.js 加载 getRequestHeaders', error);
        }
      })();
    }
    await this.scriptHeadersLoad;
    return typeof this.scriptGetRequestHeaders === 'function' ? { ...this.scriptGetRequestHeaders() } : {};
  }
  get chat(): ChatMessage[] { return this.getContext()?.chat ?? []; }
  get extensionSettings(): Record<string, unknown> { return this.getContext()?.extensionSettings ?? this.standaloneSettings; }
  get chatMetadata(): Record<string, unknown> { return this.getContext()?.chatMetadata ?? {}; }
  get characterKey(): string | null {
    const ctx = this.getContext();
    const character = ctx?.characters?.[ctx.characterId ?? -1];
    return ctx?.groupId ? `group:${ctx.groupId}` : character?.avatar ?? (ctx?.characterId != null ? String(ctx.characterId) : null);
  }
  get characterName(): string {
    const ctx = this.getContext(); return ctx?.characters?.[ctx.characterId ?? -1]?.name ?? '';
  }
  get userName(): string { return this.getContext()?.name1 ?? ''; }
  get chatId(): string | null {
    const ctx = this.getContext();
    if (!ctx || !this.chat.length || !this.accountId) return null;
    const chat = ctx.getCurrentChatId?.() ?? ctx.chatId ?? ctx.characters?.[ctx.characterId ?? -1]?.chat;
    return chat ? `${this.accountHandle}::${this.characterKey ?? 'chat'}::${chat}` : null;
  }
  get toolCallingSupported(): boolean { const context = this.getContext(); return context?.isToolCallingSupported?.() ?? context?.ToolManager?.isToolCallingSupported?.() ?? true; }
  isManagedRegexActive(id: string): boolean {
    const settings = this.extensionSettings;
    if (Array.isArray(settings.disabledExtensions) && settings.disabledExtensions.includes('regex')) return false;
    return Array.isArray(settings.regex) && settings.regex.some(rule => rule?.id === id && !rule.disabled);
  }
  async countTokens(text: string, options?: { throwOnError?: boolean }): Promise<number | undefined> {
    const counter = this.getContext()?.getTokenCountAsync;
    if (typeof counter !== 'function') return undefined;
    try {
      const count = await counter(text, 0);
      if (typeof count === 'number' && Number.isFinite(count) && count >= 0) return count;
      if (options?.throwOnError) throw new Error('宿主 Token 计数返回无效结果');
      return undefined;
    } catch (error) {
      devLogger.log('warn', 'host', '宿主 Token 计数失败，降级使用本地估算', error);
      if (options?.throwOnError) throw error;
      return undefined;
    }
  }
  hasCommand(name: string): boolean { return !!this.getContext()?.SlashCommandParser?.commands?.[name]; }
  saveSettings(): void { this.getContext()?.saveSettingsDebounced?.(); }
  async saveMetadata(): Promise<void> { await this.getContext()?.saveMetadata?.(); }
  on(eventKey: string, callback: (...args: unknown[]) => void): () => void {
    const ctx = this.getContext();
    const event = ctx?.eventTypes?.[eventKey] ?? eventKey;
    ctx?.eventSource?.on(event, callback);
    return () => { if (ctx?.eventSource?.off) ctx.eventSource.off(event, callback); else ctx?.eventSource?.removeListener?.(event, callback); };
  }
  setMemoryPrompt(text: string, settings: MemoGraphSettings): void {
    this.setPrompt('chronoweave_memory', text, settings);
  }
  setSimulationPrompt(text: string, settings: MemoGraphSettings): void {
    const context = this.getContext();
    if (!context) return;
    const hostTokens = promptHostTokens(context);
    // A never-enabled channel has no prompt to remove; preserve legacy host calls.
    if (!text && !hostTokens.some(token => simulationPromptContexts.has(token)) && !settings.simulation.enabled) return;
    for (const token of hostTokens) simulationPromptContexts.add(token);
    this.setPrompt('chronoweave_world', text, settings);
  }
  setStagePrompt(text: string, settings: MemoGraphSettings): void {
    const context = this.getContext();
    if (!context?.setExtensionPrompt) return;
    const hostTokens = promptHostTokens(context);
    if (!text && !hostTokens.some(token => stagePromptContexts.has(token))) return;
    this.setPrompt('chronoweave_stage', text, settings);
    for (const token of hostTokens) {
      if (text) stagePromptContexts.add(token);
      else stagePromptContexts.delete(token);
    }
  }
  publishGenerationPrompts(world: string, stage: string, memory: string, settings: MemoGraphSettings): void {
    // A generation replaces all three channels, including stale prompts from a prior instance.
    const context = this.getContext();
    if (context?.setExtensionPrompt) for (const token of promptHostTokens(context)) {
      simulationPromptContexts.add(token);
      stagePromptContexts.add(token);
    }
    this.setSimulationPrompt(world, settings);
    this.setStagePrompt(stage, settings);
    this.setMemoryPrompt(memory, settings);
  }
  clearAllPrompts(settings: MemoGraphSettings): void {
    this.setMemoryPrompt('', settings);
    this.setSimulationPrompt('', settings);
    this.setStagePrompt('', settings);
  }
  private setPrompt(key: string, text: string, settings: MemoGraphSettings): void {
    const ctx = this.getContext();
    const positions = ctx?.extension_prompt_types ?? { IN_PROMPT: 0, IN_CHAT: 1, BEFORE_PROMPT: 2 };
    const roles = ctx?.extension_prompt_roles ?? { SYSTEM: 0, USER: 1, ASSISTANT: 2 };
    const position = settings.budget.injectPosition === 'in_chat' ? positions.IN_CHAT : settings.budget.injectPosition === 'before_prompt' ? positions.BEFORE_PROMPT : positions.IN_PROMPT;
    ctx?.setExtensionPrompt?.(key, text, position, settings.budget.injectDepth, false, roles[settings.budget.injectRole.toUpperCase()]);
  }
  async getConnectionService(): Promise<ConnectionService | null> {
    const context = this.getContext();
    if (!context) return null;
    if (context.ConnectionManagerRequestService) return context.ConnectionManagerRequestService;
    const path = '/scripts/extensions/shared.js';
    const module = await import(/* @vite-ignore */ path) as { ConnectionManagerRequestService?: ConnectionService };
    return module.ConnectionManagerRequestService ?? null;
  }
  listProfiles(): StProfileOption[] {
    const settings = this.extensionSettings;
    if ((settings.disabledExtensions as string[] | undefined)?.includes('connection-manager')) return [];
    const manager = settings.connectionManager as { profiles?: StProfileOption[] } | undefined;
    return manager?.profiles?.map(({ id, name }) => ({ id, name })) ?? [];
  }
}

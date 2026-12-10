import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultSimulationSettings,
  type MemoGraphController,
  type MemoGraphRuntimeState,
} from '../src/types';
import { mountScriptButtons } from '../src/ui/mount';

class StubElement {
  readonly tagName: string;
  id = '';
  className = '';
  textContent = '';
  tabIndex = -1;
  checked = false;
  parentNode: StubElement | null = null;
  childNodes: StubElement[] = [];
  private attrs = new Map<string, string>();
  private listeners = new Map<string, Set<(event: unknown) => void>>();

  constructor(tagName = 'div') {
    this.tagName = tagName.toUpperCase();
  }

  get parentElement(): StubElement | null {
    return this.parentNode;
  }

  get children(): StubElement[] {
    return this.childNodes;
  }

  get classList() {
    return {
      contains: (cls: string) => this.className.split(/\s+/).filter(Boolean).includes(cls),
      add: (cls: string) => {
        const list = this.className.split(/\s+/).filter(Boolean);
        if (!list.includes(cls)) {
          list.push(cls);
          this.className = list.join(' ');
        }
      },
      remove: (cls: string) => {
        this.className = this.className
          .split(/\s+/)
          .filter((item) => item && item !== cls)
          .join(' ');
      },
    };
  }

  setAttribute(name: string, value: string): void {
    if (name === 'id') this.id = value;
    else if (name === 'class') this.className = value;
    this.attrs.set(name, String(value));
  }

  getAttribute(name: string): string | null {
    if (name === 'id') return this.id || null;
    if (name === 'class') return this.className || null;
    return this.attrs.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    if (name === 'id') return this.id.length > 0;
    if (name === 'class') return this.className.length > 0;
    return this.attrs.has(name);
  }

  contains(node: StubElement | null): boolean {
    let cur: StubElement | null = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  appendChild(child: StubElement): StubElement {
    if (child === this || child.contains(this)) {
      const err = new Error('The new child element contains the parent.');
      err.name = 'HierarchyRequestError';
      throw err;
    }
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  prepend(child: StubElement): void {
    if (child.parentNode) {
      child.parentNode.removeChild(child);
    }
    child.parentNode = this;
    this.childNodes.unshift(child);
  }

  removeChild(child: StubElement): StubElement {
    const idx = this.childNodes.indexOf(child);
    if (idx >= 0) {
      this.childNodes.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }

  remove(): void {
    this.parentNode?.removeChild(this);
  }

  addEventListener(type: string, listener: (event: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: string, listener: (event: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  listenerCount(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }

  dispatchEvent(type: string, event: Record<string, unknown> = {}): Record<string, unknown> {
    const payload = {
      type,
      defaultPrevented: false,
      preventDefault() {
        payload.defaultPrevented = true;
      },
      ...event,
    };
    for (const listener of Array.from(this.listeners.get(type) ?? [])) {
      listener(payload);
    }
    return payload;
  }

  private matchesSimple(selector: string): boolean {
    if (selector === 'div[id="qr--bar"]') {
      return this.tagName === 'DIV' && this.id === 'qr--bar';
    }
    if (selector.startsWith('.')) {
      return this.classList.contains(selector.slice(1));
    }
    if (selector.startsWith('#')) {
      return this.id === selector.slice(1);
    }
    const attrMatch = selector.match(/^\[([^=\]]+)="([^"]*)"\]$/);
    if (attrMatch) {
      return this.getAttribute(attrMatch[1]) === attrMatch[2];
    }
    return false;
  }

  querySelectorAll(selector: string): StubElement[] {
    const results: StubElement[] = [];
    const walk = (node: StubElement) => {
      for (const child of node.childNodes) {
        if (child.matchesSimple(selector)) results.push(child);
        walk(child);
      }
    };
    walk(this);
    return results;
  }

  findById(id: string): StubElement | null {
    if (this.id === id) return this;
    for (const child of this.childNodes) {
      const found = child.findById(id);
      if (found) return found;
    }
    return null;
  }
}

class StubMutationObserver {
  static instances: StubMutationObserver[] = [];
  disconnected = false;
  private callback: () => void;

  constructor(callback: () => void) {
    this.callback = callback;
    StubMutationObserver.instances.push(this);
  }

  observe(): void {
    this.disconnected = false;
  }

  disconnect(): void {
    this.disconnected = true;
  }

  trigger(): void {
    if (!this.disconnected) this.callback();
  }
}

function createStubDocument() {
  const body = new StubElement('body');
  const doc = {
    body,
    createElement(tag: string) {
      return new StubElement(tag);
    },
    getElementById(id: string) {
      return body.findById(id);
    },
    querySelectorAll(selector: string) {
      return body.querySelectorAll(selector);
    },
  };
  return doc;
}

function createStubController(options?: {
  enabled?: boolean;
  chronicleLength?: number;
  chatId?: string | null;
  simulationEnabled?: boolean;
  disabledChatIds?: string[];
  quickButtons?: { extract: boolean; reextract: boolean; simulate: boolean };
}) {
  const listeners = new Set<(state: MemoGraphRuntimeState) => void>();
  const simulation = {
    ...createDefaultSimulationSettings(),
    enabled: options?.simulationEnabled ?? true,
    disabledChatIds: options?.disabledChatIds ?? [],
  };
  const state = {
    chatId: options?.chatId === undefined ? 'chat-1' : options.chatId,
    settings: {
      enabled: options?.enabled ?? true,
      theme: 'warm_parchment',
      quickButtons: options?.quickButtons ?? {
        extract: true,
        reextract: true,
        simulate: true,
      },
      simulation,
    },
    chronicle: Array.from({ length: options?.chronicleLength ?? 3 }, (_, i) => ({
      floorId: i,
    })),
  } as unknown as MemoGraphRuntimeState;

  const extractPendingFloors = vi.fn(async () => ({ processed: 1, failed: 0 }));
  const reextractFloor = vi.fn(async () => {});
  const runSimulationStep = vi.fn(async () => {});
  const reportError = vi.fn();

  const controller = {
    getState: () => state,
    subscribe: (listener: (next: MemoGraphRuntimeState) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    extractPendingFloors,
    reextractFloor,
    runSimulationStep,
    reportError,
  } as unknown as MemoGraphController & { reportError: ReturnType<typeof vi.fn> };

  const emit = () => {
    for (const listener of Array.from(listeners)) {
      listener(state);
    }
  };

  return {
    controller,
    state,
    listeners,
    emit,
    spies: {
      extractPendingFloors,
      reextractFloor,
      runSimulationStep,
      reportError,
    },
  };
}

describe('mountScriptButtons', () => {
  const origDocument = (globalThis as Record<string, unknown>).document;
  const origMutationObserver = (globalThis as Record<string, unknown>).MutationObserver;
  const origSillyTavern = (globalThis as Record<string, unknown>).SillyTavern;

  let doc: ReturnType<typeof createStubDocument>;
  let sendForm: StubElement;
  let hostExtensionSettings: Record<string, unknown>;

  beforeEach(() => {
    StubMutationObserver.instances = [];
    doc = createStubDocument();
    sendForm = new StubElement('form');
    sendForm.id = 'send_form';
    const textarea = new StubElement('textarea');
    textarea.id = 'send_textarea';
    sendForm.appendChild(textarea);
    doc.body.appendChild(sendForm);

    hostExtensionSettings = {};
    Object.assign(globalThis, {
      document: doc,
      MutationObserver: StubMutationObserver,
      SillyTavern: {
        getContext: () => ({
          extensionSettings: hostExtensionSettings,
        }),
      },
    });
  });

  afterEach(() => {
    Object.assign(globalThis, {
      document: origDocument,
      MutationObserver: origMutationObserver,
      SillyTavern: origSillyTavern,
    });
  });

  it('creates .mg--qr--bar at the start of #send_form and mounts only the 3 manual action buttons without remounting', () => {
    const { controller } = createStubController({ simulationEnabled: true, chatId: 'chat-1' });
    const unmount = mountScriptButtons(controller);

    const bar = sendForm.children[0];
    expect(bar.id).toBe('qr--bar');
    expect(bar.classList.contains('mg--qr--bar')).toBe(true);
    expect(bar.classList.contains('flex-container')).toBe(true);
    expect(bar.classList.contains('flexGap5')).toBe(true);

    const container = doc.getElementById('memograph-script-buttons');
    expect(container).not.toBeNull();
    expect(container?.parentNode).toBe(bar);
    expect(container?.children.map((c) => c.getAttribute('data-mg-script-btn'))).toEqual([
      'extract',
      'reextract',
      'simulate',
    ]);
    expect(container?.children.map((c) => c.textContent)).toEqual([
      '📝 抽取记忆',
      '🔄 同步重抽',
      '🌀 推演一拍',
    ]);

    const barAppendSpy = vi.spyOn(bar, 'appendChild');
    const containerAppendSpy = vi.spyOn(container!, 'appendChild');
    StubMutationObserver.instances[0].trigger();
    expect(barAppendSpy).not.toHaveBeenCalled();
    expect(containerAppendSpy).not.toHaveBeenCalled();

    unmount();
  });

  it('dynamically hides and shows buttons based on quickButtons toggles and per-chat simulation eligibility', () => {
    const { controller, state, emit } = createStubController({
      simulationEnabled: false,
      chatId: 'chat-a',
    });
    const unmount = mountScriptButtons(controller);

    const getIds = () =>
      doc
        .getElementById('memograph-script-buttons')
        ?.children.map((c) => c.getAttribute('data-mg-script-btn')) ?? [];

    // Simulation globally disabled -> simulate button hidden
    expect(getIds()).toEqual(['extract', 'reextract']);

    // Enable simulation globally -> simulate appears
    state.settings.simulation.enabled = true;
    emit();
    expect(getIds()).toEqual(['extract', 'reextract', 'simulate']);

    // Disable simulation for current chat -> simulate automatically hides
    state.settings.simulation.disabledChatIds = ['chat-a'];
    emit();
    expect(getIds()).toEqual(['extract', 'reextract']);

    // Switch to another chat not in disabledChatIds -> simulate reappears
    state.chatId = 'chat-b';
    emit();
    expect(getIds()).toEqual(['extract', 'reextract', 'simulate']);

    // No open chat (chatId = null) -> simulate hides
    state.chatId = null;
    emit();
    expect(getIds()).toEqual(['extract', 'reextract']);

    // Restore chat, then toggle quickButtons.simulate off
    state.chatId = 'chat-b';
    state.settings.quickButtons.simulate = false;
    emit();
    expect(getIds()).toEqual(['extract', 'reextract']);

    // Toggle extract off, then back on -> deterministic order preserved
    state.settings.quickButtons.extract = false;
    emit();
    expect(getIds()).toEqual(['reextract']);

    state.settings.quickButtons.extract = true;
    state.settings.quickButtons.simulate = true;
    emit();
    expect(getIds()).toEqual(['extract', 'reextract', 'simulate']);

    // Turn all quickButtons off -> container and owned bar clean up completely
    state.settings.quickButtons = { extract: false, reextract: false, simulate: false };
    emit();
    expect(doc.getElementById('memograph-script-buttons')).toBeNull();
    expect(sendForm.querySelectorAll('.mg--qr--bar')).toHaveLength(0);

    unmount();
  });

  it('reuses existing external #qr--bar and yields .mg--qr--bar when an external #qr--bar appears later', () => {
    // Case A: external #qr--bar already exists
    const existingBar = new StubElement('div');
    existingBar.id = 'qr--bar';
    existingBar.className = 'flex-container flexGap5';
    sendForm.prepend(existingBar);

    const { controller } = createStubController();
    const unmountA = mountScriptButtons(controller);
    expect(sendForm.querySelectorAll('div[id="qr--bar"]')).toHaveLength(1);
    expect(doc.getElementById('memograph-script-buttons')?.parentNode).toBe(existingBar);
    unmountA();

    // Case B: .mg--qr--bar created first, then external #qr--bar is inserted
    existingBar.remove();
    const unmountB = mountScriptButtons(controller);
    const mgBar = sendForm.querySelectorAll('div[id="qr--bar"]')[0];
    expect(mgBar.classList.contains('mg--qr--bar')).toBe(true);

    const hostBar = new StubElement('div');
    hostBar.id = 'qr--bar';
    hostBar.className = 'flex-container flexGap5';
    sendForm.appendChild(hostBar);

    StubMutationObserver.instances[StubMutationObserver.instances.length - 1].trigger();

    const barsAfter = sendForm.querySelectorAll('div[id="qr--bar"]');
    expect(barsAfter).toHaveLength(1);
    expect(barsAfter[0]).toBe(hostBar);
    expect(doc.getElementById('memograph-script-buttons')?.parentNode).toBe(hostBar);

    unmountB();
  });

  it('handles 3 manual button clicks, pointerdown preventDefault, keyboard activation, and error reporting', async () => {
    const { controller, state, spies } = createStubController({
      chronicleLength: 4,
      simulationEnabled: true,
    });
    const unmount = mountScriptButtons(controller);
    const container = doc.getElementById('memograph-script-buttons')!;
    const [extractBtn, reextractBtn, simulateBtn] = container.children;

    const pdEvent = extractBtn.dispatchEvent('pointerdown');
    expect(pdEvent.defaultPrevented).toBe(true);

    extractBtn.dispatchEvent('click');
    expect(spies.extractPendingFloors).toHaveBeenCalledTimes(1);

    reextractBtn.dispatchEvent('click');
    expect(spies.reextractFloor).toHaveBeenCalledWith(3);

    // Keyboard activation (Enter & Space)
    const enterEvt = simulateBtn.dispatchEvent('keydown', { key: 'Enter' });
    expect(enterEvt.defaultPrevented).toBe(true);
    expect(spies.runSimulationStep).toHaveBeenCalledTimes(1);

    const spaceEvt = extractBtn.dispatchEvent('keydown', { key: ' ' });
    expect(spaceEvt.defaultPrevented).toBe(true);
    expect(spies.extractPendingFloors).toHaveBeenCalledTimes(2);

    // Empty chronicle skips reextract
    state.chronicle = [];
    reextractBtn.dispatchEvent('click');
    expect(spies.reextractFloor).toHaveBeenCalledTimes(1);

    // Async rejections report error
    const boom = new Error('extract failed');
    spies.extractPendingFloors.mockRejectedValueOnce(boom);
    extractBtn.dispatchEvent('click');
    await Promise.resolve();
    await Promise.resolve();
    expect(spies.reportError).toHaveBeenCalledWith(boom);

    const simErr = new Error('simulation failed');
    spies.runSimulationStep.mockRejectedValueOnce(simErr);
    simulateBtn.dispatchEvent('click');
    await Promise.resolve();
    await Promise.resolve();
    expect(spies.reportError).toHaveBeenCalledWith(simErr);

    unmount();
  });

  it('supports combined mode, preserves third-party injected buttons on disable/unmount, and cleans up empty owned containers', () => {
    hostExtensionSettings.quickReplyV2 = { isCombined: true };
    const checkbox = new StubElement('input');
    checkbox.id = 'qr--isCombined';
    checkbox.checked = true;
    doc.body.appendChild(checkbox);

    const { controller, state, emit, listeners } = createStubController();
    const unmount = mountScriptButtons(controller);

    const bar = sendForm.querySelectorAll('div[id="qr--bar"]')[0];
    const owned = bar.querySelectorAll('[data-mg-owned="true"]')[0];
    expect(owned).toBeDefined();
    expect(doc.getElementById('memograph-script-buttons')?.parentNode).toBe(owned);
    expect(checkbox.listenerCount('change')).toBe(1);

    // Toggle isCombined off via #qr--isCombined change event -> moves directly to #qr--bar & removes empty owned container
    hostExtensionSettings.quickReplyV2 = { isCombined: false };
    checkbox.checked = false;
    checkbox.dispatchEvent('change');
    expect(doc.getElementById('memograph-script-buttons')?.parentNode).toBe(bar);
    expect(bar.querySelectorAll('[data-mg-owned="true"]')).toHaveLength(0);

    // Toggle back to combined mode and inject a third-party button inside #memograph-script-buttons
    hostExtensionSettings.quickReplyV2 = { isCombined: true };
    checkbox.checked = true;
    checkbox.dispatchEvent('change');
    const container = doc.getElementById('memograph-script-buttons')!;
    const foreignBtn = new StubElement('div');
    foreignBtn.className = 'qr--button twintail-btn';
    foreignBtn.textContent = '双马尾';
    container.appendChild(foreignBtn);

    // Disabling plugin rescues foreign button to #qr--bar and cleans up own buttons + empty owned wrapper
    state.settings.enabled = false;
    emit();
    expect(doc.getElementById('memograph-script-buttons')).toBeNull();
    expect(bar.querySelectorAll('[data-mg-owned="true"]')).toHaveLength(0);
    expect(foreignBtn.parentNode).toBe(bar);
    expect(bar.parentNode).toBe(sendForm);

    // Re-enable, remove foreign button, then unmount -> everything including .mg--qr--bar is removed and listeners detached
    state.settings.enabled = true;
    emit();
    foreignBtn.remove();
    expect(doc.getElementById('memograph-script-buttons')).not.toBeNull();

    unmount();
    expect(doc.getElementById('memograph-script-buttons')).toBeNull();
    expect(sendForm.querySelectorAll('[data-mg-owned="true"]')).toHaveLength(0);
    expect(sendForm.querySelectorAll('.mg--qr--bar')).toHaveLength(0);
    expect(listeners.size).toBe(0);
    expect(checkbox.listenerCount('change')).toBe(0);
    expect(StubMutationObserver.instances[0].disconnected).toBe(true);
  });

  it('ignores .qr--buttons descendants injected inside #memograph-script-buttons in combined mode', () => {
    hostExtensionSettings.quickReplyV2 = { isCombined: true };

    const { controller } = createStubController();
    const unmount = mountScriptButtons(controller);

    const bar = sendForm.querySelectorAll('div[id="qr--bar"]')[0];
    const owned = bar.querySelectorAll('[data-mg-owned="true"]')[0];
    const container = doc.getElementById('memograph-script-buttons')!;

    const injectedGroup = new StubElement('div');
    injectedGroup.className = 'qr--buttons third-party-group';
    container.appendChild(injectedGroup);

    expect(() => {
      StubMutationObserver.instances[0].trigger();
    }).not.toThrow();

    expect(container.parentNode).toBe(owned);
    expect(container.parentNode).not.toBe(injectedGroup);

    unmount();
  });

  it('reflects simulationJob busy state on simulate button and ignores re-entrant clicks until idle', () => {
    const { controller, state, emit, spies } = createStubController({
      simulationEnabled: true,
      chatId: 'chat-1',
    });
    state.simulationJob = null;

    const unmount = mountScriptButtons(controller);
    const container = doc.getElementById('memograph-script-buttons')!;
    const simulateBtn = container.children.find(
      (c) => c.getAttribute('data-mg-script-btn') === 'simulate',
    )!;

    expect(simulateBtn.classList.contains('mg-qr-btn--busy')).toBe(false);
    expect(simulateBtn.getAttribute('aria-busy')).toBe('false');
    expect(simulateBtn.getAttribute('aria-disabled')).toBe('false');
    expect(simulateBtn.textContent).toBe('🌀 推演一拍');

    // Enter busy state while simulation job is running
    state.simulationJob = {
      chatId: 'chat-1',
      floorId: 2,
      swipeId: 0,
      mode: 'ripple',
      stage: 'calling_llm',
      startedAt: Date.now(),
    };
    emit();

    expect(simulateBtn.classList.contains('mg-qr-btn--busy')).toBe(true);
    expect(simulateBtn.getAttribute('aria-busy')).toBe('true');
    expect(simulateBtn.getAttribute('aria-disabled')).toBe('true');
    expect(simulateBtn.textContent).toBe('⏳ 推演中…');

    // Repeated mouse click & keyboard activation while busy must be ignored
    simulateBtn.dispatchEvent('click');
    simulateBtn.dispatchEvent('keydown', { key: 'Enter' });
    simulateBtn.dispatchEvent('keydown', { key: ' ' });
    expect(spies.runSimulationStep).not.toHaveBeenCalled();

    // Return to idle -> busy styling clears and clicks work again
    state.simulationJob = null;
    emit();

    expect(simulateBtn.classList.contains('mg-qr-btn--busy')).toBe(false);
    expect(simulateBtn.getAttribute('aria-busy')).toBe('false');
    expect(simulateBtn.getAttribute('aria-disabled')).toBe('false');
    expect(simulateBtn.textContent).toBe('🌀 推演一拍');

    simulateBtn.dispatchEvent('click');
    expect(spies.runSimulationStep).toHaveBeenCalledTimes(1);

    unmount();
  });
});

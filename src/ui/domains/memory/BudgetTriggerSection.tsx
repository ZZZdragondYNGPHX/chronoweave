import { ChevronDown, ChevronRight, Scissors, SlidersHorizontal } from 'lucide-preact';
import { useState } from 'preact/hooks';
import type {
  MemoGraphController,
  MemoGraphSettings,
  TriggerMode,
  TruncationMode,
} from '../../../types';

interface BudgetTriggerSectionProps {
  settings: MemoGraphSettings;
  controller: MemoGraphController;
}

export function BudgetTriggerSection({ settings, controller }: BudgetTriggerSectionProps) {
  const [syncingRegex, setSyncingRegex] = useState(false);
  const [advancedBudgetOpen, setAdvancedBudgetOpen] = useState(false);
  const [advancedTriggerOpen, setAdvancedTriggerOpen] = useState(false);

  return (
    <div class="mg-col" style={{ gap: '16px' }}>
      {/* Card 1: Truncation */}
      <div class="mg-card" style={{ padding: '18px 20px' }}>
        <div class="mg-row-between" style={{ marginBottom: '12px', flexWrap: 'wrap', gap: '8px' }}>
          <div>
            <h2 class="mg-section-heading" style={{ marginBottom: '2px' }}>
              远楼层截断方式
            </h2>
            <p class="mg-hint" style={{ margin: 0 }}>
              只裁剪发给模型的历史窗，不删除原聊天记录；召回只补全已截断的早期记忆。
            </p>
          </div>
          <button
            type="button"
            class="mg-btn mg-btn--sm"
            disabled={syncingRegex}
            onClick={async () => {
              setSyncingRegex(true);
              try {
                await controller.syncTruncationRegexNow();
              } finally {
                setSyncingRegex(false);
              }
            }}
          >
            <Scissors size={13} />
            {syncingRegex ? '同步中…' : '同步受管正则'}
          </button>
        </div>

        <div class="mg-mode-cards" style={{ marginBottom: '16px' }}>
          {(
            [
              {
                mode: 'regex' as TruncationMode,
                title: '受管隐藏正则（推荐）',
                desc: '借 SillyTavern 正则隐藏早期楼层，仅影响发送上下文，不改动聊天记录。',
              },
              {
                mode: 'interceptor' as TruncationMode,
                title: '请求副本裁剪',
                desc: '发送前仅在请求副本中保留最近 X 楼，零正则依赖。',
              },
              {
                mode: 'disabled' as TruncationMode,
                title: '不主动截断',
                desc: '关闭插件截断；如果你手动 /hide 楼层，仍会自动按隐藏范围召回。',
              },
            ] as const
          ).map((item) => (
            <button
              key={item.mode}
              type="button"
              class={`mg-mode-card ${
                settings.truncation.mode === item.mode ? 'mg-mode-card--active' : ''
              }`}
              onClick={() =>
                controller.updateSettings((prev) => ({
                  ...prev,
                  truncation: { ...prev.truncation, mode: item.mode },
                }))
              }
            >
              <strong style={{ fontSize: '13px' }}>{item.title}</strong>
              <span class="mg-hint">{item.desc}</span>
            </button>
          ))}
        </div>

        <div class="mg-form-grid">
          <div class="mg-field mg-form-span-2">
            <label class="mg-label">
              <span>保留最近楼层数（活跃发送窗）</span>
              <span class="mg-mono" style={{ fontWeight: 700 }}>
                最近 {settings.truncation.keepRecentFloors} 楼
              </span>
            </label>
            <div class="mg-row">
              <input
                type="range"
                class="mg-range"
                min={2}
                max={40}
                step={1}
                value={settings.truncation.keepRecentFloors}
                onInput={(e) =>
                  controller.updateSettings((prev) => ({
                    ...prev,
                    truncation: {
                      ...prev.truncation,
                      keepRecentFloors: Number((e.target as HTMLInputElement).value),
                    },
                  }))
                }
              />
              <input
                type="number"
                class="mg-input mg-mono"
                style={{ width: '78px' }}
                min={1}
                max={200}
                value={settings.truncation.keepRecentFloors}
                onInput={(e) =>
                  controller.updateSettings((prev) => ({
                    ...prev,
                    truncation: {
                      ...prev.truncation,
                      keepRecentFloors: Math.max(
                        1,
                        Number((e.target as HTMLInputElement).value) || 8,
                      ),
                    },
                  }))
                }
              />
            </div>
          </div>

          <div class="mg-row-between">
            <div>
              <div class="mg-label">始终保留第 0 楼开场白</div>
              <div class="mg-hint">动态放过第 0 楼，防止开场设定丢失</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.truncation.alwaysKeepFloor0}
              class={`mg-switch ${settings.truncation.alwaysKeepFloor0 ? 'mg-switch--on' : ''}`}
              onClick={() =>
                controller.updateSettings((prev) => ({
                  ...prev,
                  truncation: {
                    ...prev.truncation,
                    alwaysKeepFloor0: !prev.truncation.alwaysKeepFloor0,
                  },
                }))
              }
            >
              <span class="mg-switch-thumb" />
            </button>
          </div>

          <div class="mg-row-between">
            <div>
              <div class="mg-label">第 0 楼纳入图谱初始化</div>
              <div class="mg-hint">从开场白抽取初始人物与背景设定</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.truncation.includeFloor0InGraph}
              class={`mg-switch ${
                settings.truncation.includeFloor0InGraph ? 'mg-switch--on' : ''
              }`}
              onClick={() =>
                controller.updateSettings((prev) => ({
                  ...prev,
                  truncation: {
                    ...prev.truncation,
                    includeFloor0InGraph: !prev.truncation.includeFloor0InGraph,
                  },
                }))
              }
            >
              <span class="mg-switch-thumb" />
            </button>
          </div>
        </div>
      </div>

      {/* Card 2: Token Budget & Prompt Injection */}
      <div class="mg-card" style={{ padding: '18px 20px' }}>
        <h2 class="mg-section-heading" style={{ marginBottom: '2px' }}>
          Token 预算与注入位置
        </h2>
        <p class="mg-hint" style={{ margin: '0 0 14px' }}>
          某通道未用完的配额会自动流转给其余通道，总长度始终控制在预算内。
        </p>

        <div class="mg-form-grid">
          <div class="mg-field mg-form-span-2">
            <label class="mg-label">
              <span>记忆注入总预算</span>
              <span class="mg-mono" style={{ fontWeight: 700 }}>
                {settings.budget.totalTokens} tokens
              </span>
            </label>
            <div class="mg-row">
              <input
                type="range"
                class="mg-range"
                min={600}
                max={12000}
                step={200}
                value={settings.budget.totalTokens}
                onInput={(e) =>
                  controller.updateSettings((prev) => ({
                    ...prev,
                    budget: {
                      ...prev.budget,
                      totalTokens: Number((e.target as HTMLInputElement).value),
                    },
                  }))
                }
              />
              <input
                type="number"
                class="mg-input mg-mono"
                style={{ width: '92px' }}
                min={300}
                max={32000}
                step={100}
                value={settings.budget.totalTokens}
                onInput={(e) =>
                  controller.updateSettings((prev) => ({
                    ...prev,
                    budget: {
                      ...prev.budget,
                      totalTokens: Math.max(
                        300,
                        Number((e.target as HTMLInputElement).value) || 3200,
                      ),
                    },
                  }))
                }
              />
            </div>
          </div>

          <div class="mg-field">
            <label class="mg-label">注入位置</label>
            <select
              class="mg-select"
              value={settings.budget.injectPosition}
              onChange={(e) =>
                controller.updateSettings((prev) => ({
                  ...prev,
                  budget: {
                    ...prev.budget,
                    injectPosition: (e.target as HTMLSelectElement)
                      .value as MemoGraphSettings['budget']['injectPosition'],
                  },
                }))
              }
            >
              <option value="in_chat">In-Chat 指定深度注入</option>
              <option value="before_prompt">主提示词之前（Before Prompt）</option>
              <option value="after_prompt">主提示词之后（After Prompt）</option>
            </select>
          </div>

          <div class="mg-field">
            <label class="mg-label">注入深度 / 角色</label>
            <div class="mg-row">
              <input
                type="number"
                min={0}
                max={20}
                class="mg-input mg-mono"
                style={{ width: '80px' }}
                disabled={settings.budget.injectPosition !== 'in_chat'}
                value={settings.budget.injectDepth}
                onInput={(e) =>
                  controller.updateSettings((prev) => ({
                    ...prev,
                    budget: {
                      ...prev.budget,
                      injectDepth: Math.max(0, Number((e.target as HTMLInputElement).value) || 0),
                    },
                  }))
                }
              />
              <select
                class="mg-select"
                value={settings.budget.injectRole}
                onChange={(e) =>
                  controller.updateSettings((prev) => ({
                    ...prev,
                    budget: {
                      ...prev.budget,
                      injectRole: (e.target as HTMLSelectElement)
                        .value as MemoGraphSettings['budget']['injectRole'],
                    },
                  }))
                }
              >
                <option value="system">System</option>
                <option value="user">User</option>
                <option value="assistant">Assistant</option>
              </select>
            </div>
          </div>
        </div>

        {/* Collapsible Fine-Tuning Bucket Ratios */}
        <div class="mg-guard-collapse" style={{ marginTop: '14px' }}>
          <button
            type="button"
            class="mg-guard-collapse-head"
            aria-expanded={advancedBudgetOpen}
            onClick={() => setAdvancedBudgetOpen((v) => !v)}
          >
            <div class="mg-row" style={{ gap: '8px' }}>
              {advancedBudgetOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
              <SlidersHorizontal size={14} style={{ color: 'var(--mg-entity)' }} />
              <span class="mg-guard-collapse-title">分桶占比与连续桥上限</span>
            </div>
            <span class="mg-badge mg-mono">
              桥 {Math.round(settings.budget.bridgeRatio * 100)}% · 图{' '}
              {Math.round(settings.budget.graphRatio * 100)}% · 引{' '}
              {Math.round(settings.budget.quoteRatio * 100)}%
            </span>
          </button>

          {advancedBudgetOpen && (
            <div class="mg-guard-collapse-body">
              <div class="mg-form-grid">
                <div class="mg-field">
                  <label class="mg-label">
                    <span>截断连续桥占比</span>
                    <span class="mg-mono">
                      {Math.round(settings.budget.bridgeRatio * 100)}% (≈
                      {Math.round(settings.budget.totalTokens * settings.budget.bridgeRatio)}t)
                    </span>
                  </label>
                  <input
                    type="range"
                    class="mg-range"
                    min={0.1}
                    max={0.7}
                    step={0.05}
                    value={settings.budget.bridgeRatio}
                    onInput={(e) =>
                      controller.updateSettings((prev) => ({
                        ...prev,
                        budget: {
                          ...prev.budget,
                          bridgeRatio: Number((e.target as HTMLInputElement).value),
                        },
                      }))
                    }
                  />
                </div>

                <div class="mg-field">
                  <label class="mg-label">
                    <span>远期图谱占比</span>
                    <span class="mg-mono">
                      {Math.round(settings.budget.graphRatio * 100)}% (≈
                      {Math.round(settings.budget.totalTokens * settings.budget.graphRatio)}t)
                    </span>
                  </label>
                  <input
                    type="range"
                    class="mg-range"
                    min={0.1}
                    max={0.75}
                    step={0.05}
                    value={settings.budget.graphRatio}
                    onInput={(e) =>
                      controller.updateSettings((prev) => ({
                        ...prev,
                        budget: {
                          ...prev.budget,
                          graphRatio: Number((e.target as HTMLInputElement).value),
                        },
                      }))
                    }
                  />
                </div>

                <div class="mg-field">
                  <label class="mg-label">
                    <span>关键原句占比</span>
                    <span class="mg-mono">
                      {Math.round(settings.budget.quoteRatio * 100)}% (≈
                      {Math.round(settings.budget.totalTokens * settings.budget.quoteRatio)}t)
                    </span>
                  </label>
                  <input
                    type="range"
                    class="mg-range"
                    min={0.05}
                    max={0.5}
                    step={0.05}
                    value={settings.budget.quoteRatio}
                    onInput={(e) =>
                      controller.updateSettings((prev) => ({
                        ...prev,
                        budget: {
                          ...prev.budget,
                          quoteRatio: Number((e.target as HTMLInputElement).value),
                        },
                      }))
                    }
                  />
                </div>

                <div class="mg-field">
                  <label class="mg-label">连续桥最大回溯楼层</label>
                  <input
                    type="number"
                    min={1}
                    max={50}
                    class="mg-input mg-mono"
                    value={settings.budget.bridgeMaxFloors}
                    onInput={(e) =>
                      controller.updateSettings((prev) => ({
                        ...prev,
                        budget: {
                          ...prev.budget,
                          bridgeMaxFloors: Math.max(
                            1,
                            Number((e.target as HTMLInputElement).value) || 10,
                          ),
                        },
                      }))
                    }
                  />
                </div>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Card 3: Extraction Trigger & MVU Waiting */}
      <div class="mg-card" style={{ padding: '18px 20px' }}>
        <h2 class="mg-section-heading" style={{ marginBottom: '2px' }}>
          抽取触发与 MVU 协同
        </h2>
        <p class="mg-hint" style={{ margin: '0 0 14px' }}>
          控制何时触发后台记忆抽取，以及与 MVU 变量插件的等待配合。
        </p>

        <div class="mg-form-grid">
          <div class="mg-field">
            <label class="mg-label">触发方式</label>
            <select
              class="mg-select"
              value={settings.trigger.mode}
              onChange={(e) =>
                controller.updateSettings((prev) => ({
                  ...prev,
                  trigger: {
                    ...prev.trigger,
                    mode: (e.target as HTMLSelectElement).value as TriggerMode,
                  },
                }))
              }
            >
              <option value="manual_qr">手动点击快捷按钮抽取（默认零干扰）</option>
              <option value="auto_async">AI 回复后自动后台抽取</option>
            </select>
          </div>

          <div class="mg-row-between">
            <div>
              <div class="mg-label">自动等待 MVU 写入完成</div>
              <div class="mg-hint">
                自动抽取前最多等待 {settings.trigger.mvuWaitTimeoutMs}ms
              </div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={settings.trigger.autoWaitMvu}
              class={`mg-switch ${settings.trigger.autoWaitMvu ? 'mg-switch--on' : ''}`}
              onClick={() =>
                controller.updateSettings((prev) => ({
                  ...prev,
                  trigger: {
                    ...prev.trigger,
                    autoWaitMvu: !prev.trigger.autoWaitMvu,
                  },
                }))
              }
            >
              <span class="mg-switch-thumb" />
            </button>
          </div>
        </div>

        <div class="mg-guard-collapse" style={{ marginTop: '14px' }}>
          <button
            type="button"
            class="mg-guard-collapse-head"
            aria-expanded={advancedTriggerOpen}
            onClick={() => setAdvancedTriggerOpen((v) => !v)}
          >
            <div class="mg-row" style={{ gap: '8px' }}>
              {advancedTriggerOpen ? <ChevronDown size={15} /> : <ChevronRight size={15} />}
              <SlidersHorizontal size={14} style={{ color: 'var(--mg-event)' }} />
              <span class="mg-guard-collapse-title">进阶触发与 MVU 等待参数</span>
            </div>
            <span class="mg-badge">
              {settings.trigger.extractUserFloors ? '单抽用户楼' : '合抽用户楼'}
            </span>
          </button>

          {advancedTriggerOpen && (
            <div class="mg-guard-collapse-body">
              <div class="mg-form-grid">
                <div class="mg-row-between mg-form-span-2">
                  <div>
                    <div class="mg-label">单独抽取用户消息楼层</div>
                    <div class="mg-hint">
                      默认关闭（用户发言会随下一楼 AI 回复一并抽取，更省次数）。
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={settings.trigger.extractUserFloors}
                    class={`mg-switch ${
                      settings.trigger.extractUserFloors ? 'mg-switch--on' : ''
                    }`}
                    onClick={() =>
                      controller.updateSettings((prev) => ({
                        ...prev,
                        trigger: {
                          ...prev.trigger,
                          extractUserFloors: !prev.trigger.extractUserFloors,
                        },
                      }))
                    }
                  >
                    <span class="mg-switch-thumb" />
                  </button>
                </div>

                <div class="mg-field">
                  <label class="mg-label">MVU 等待上限（ms）</label>
                  <input
                    type="number"
                    min={1000}
                    max={30000}
                    step={500}
                    class="mg-input mg-mono"
                    value={settings.trigger.mvuWaitTimeoutMs}
                    onInput={(e) =>
                      controller.updateSettings((prev) => ({
                        ...prev,
                        trigger: {
                          ...prev.trigger,
                          mvuWaitTimeoutMs: Math.min(
                            30000,
                            Math.max(1000, Number((e.target as HTMLInputElement).value) || 8000),
                          ),
                        },
                      }))
                    }
                  />
                </div>

                <div class="mg-field">
                  <label class="mg-label">MVU 后续变更处理</label>
                  <select
                    class="mg-select"
                    value={settings.trigger.mvuChangeAction}
                    onChange={(e) =>
                      controller.updateSettings((prev) => ({
                        ...prev,
                        trigger: {
                          ...prev.trigger,
                          mvuChangeAction: (e.target as HTMLSelectElement)
                            .value as MemoGraphSettings['trigger']['mvuChangeAction'],
                        },
                      }))
                    }
                  >
                    <option value="mark_stale">仅标记，不自动重抽</option>
                    <option value="debounce_auto">防抖后自动同步重抽</option>
                  </select>
                </div>

                {settings.trigger.mvuChangeAction === 'debounce_auto' && (
                  <div class="mg-field">
                    <label class="mg-label">重抽防抖间隔（秒）</label>
                    <input
                      type="number"
                      min={2}
                      max={60}
                      class="mg-input mg-mono"
                      value={settings.trigger.mvuDebounceSec}
                      onInput={(e) =>
                        controller.updateSettings((prev) => ({
                          ...prev,
                          trigger: {
                            ...prev.trigger,
                            mvuDebounceSec: Math.min(
                              60,
                              Math.max(2, Number((e.target as HTMLInputElement).value) || 8),
                            ),
                          },
                        }))
                      }
                    />
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

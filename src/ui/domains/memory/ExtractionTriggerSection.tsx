import type { MemoGraphController, MemoGraphSettings, TriggerMode } from '../../../types';

interface ExtractionTriggerSectionProps {
  settings: MemoGraphSettings;
  controller: MemoGraphController;
}

const TRIGGER_MODE_CARDS: ReadonlyArray<{
  mode: TriggerMode;
  title: string;
  tag: string;
  desc: string;
}> = [
  {
    mode: 'manual_qr',
    title: '手动抽取',
    tag: '手动',
    desc: '仅手动触发',
  },
  {
    mode: 'auto_previous',
    title: '自动抽取上楼层',
    tag: '推荐',
    desc: '发下条时异步抽取上一楼',
  },
];

export function ExtractionTriggerSection({
  settings,
  controller,
}: ExtractionTriggerSectionProps) {
  return (
    <div class="mg-col" style={{ gap: '16px' }}>
      {/* Mode Cards */}
      <div class="mg-card mg-section-card">
        <h3 class="mg-section-heading" style={{ marginBottom: '12px' }}>
          触发方式
        </h3>

        <div
          class="mg-mode-cards"
          style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))' }}
          role="group"
          aria-label="记忆抽取触发方式"
        >
          {TRIGGER_MODE_CARDS.map((item) => {
            const isSelected = settings.trigger.mode === item.mode;
            return (
              <button
                key={item.mode}
                type="button"
                aria-pressed={isSelected}
                class={`mg-mode-card ${isSelected ? 'mg-mode-card--active' : ''}`}
                onClick={() =>
                  void controller.updateSettings((prev) => ({
                    ...prev,
                    trigger: {
                      ...prev.trigger,
                      mode: item.mode,
                    },
                  }))
                }
              >
                <div class="mg-mode-card-head">
                  <span class="mg-mode-card-title">{item.title}</span>
                  <span
                    class={`mg-badge ${isSelected ? 'mg-badge--success' : 'mg-mode-card-tag'}`}
                  >
                    {item.tag}
                  </span>
                </div>
                <div class="mg-mode-card-desc">{item.desc}</div>
              </button>
            );
          })}
        </div>
      </div>

      {/* Floor Scope */}
      <div class="mg-card mg-section-card">
        <div class="mg-row-between" style={{ gap: '12px' }}>
          <div style={{ minWidth: 0 }}>
            <div class="mg-label">单独抽取用户消息楼层</div>
          </div>
          <button
            type="button"
            role="switch"
            aria-label="单独抽取用户消息楼层"
            aria-checked={settings.trigger.extractUserFloors}
            class={`mg-switch ${settings.trigger.extractUserFloors ? 'mg-switch--on' : ''}`}
            onClick={() =>
              void controller.updateSettings((prev) => ({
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
      </div>
    </div>
  );
}

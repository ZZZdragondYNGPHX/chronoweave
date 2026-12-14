import { useEffect, useRef, useState } from 'preact/hooks';
import type { MemoGraphController, PendingRollRecallPrompt } from '../../types';

interface RollRecallModalProps {
  prompt: PendingRollRecallPrompt | null;
  controller: MemoGraphController;
}

export function RollRecallModal({ prompt, controller }: RollRecallModalProps) {
  const [rememberMode, setRememberMode] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const primaryButtonRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    setRememberMode(false);
  }, [prompt?.id]);

  useEffect(() => {
    if (!prompt) return;
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    primaryButtonRef.current?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing) return;
      if (e.key === 'Escape') {
        // Require explicit button selection so the interceptor cannot hang silently.
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (e.key !== 'Tab') return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = Array.from(
        dialog.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      );
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement as HTMLElement | null;
      if (!active || !dialog.contains(active)) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && active === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      if (previousFocus && previousFocus.isConnected) {
        previousFocus.focus();
      }
    };
  }, [prompt?.id]);

  if (!prompt) {
    return null;
  }

  const timeLabel = new Date(prompt.previousTimestamp).toLocaleTimeString();
  const summaryText = prompt.previousSummary.trim();

  return (
    <div
      class="mg-roll-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="mg-roll-modal-title"
    >
      <div ref={dialogRef} class="mg-roll-modal-dialog">
        <div class="mg-roll-modal-head">
          <h2 id="mg-roll-modal-title" class="mg-roll-modal-title">
            Roll 正文记忆选择
          </h2>
          <span class="mg-badge mg-badge--entity">
            {prompt.generationType === 'swipe' ? 'Swipe 换分支' : 'Regenerate 重新生成'}
          </span>
        </div>

        <p class="mg-roll-modal-desc">
          检测到与上次生成相同的历史上下文，请选择本次正文注入的记忆方式：
        </p>

        <div class="mg-roll-modal-summary-box">
          <div class="mg-roll-modal-meta mg-mono">
            <span>上次召回：{timeLabel}</span>
            <span aria-hidden="true">·</span>
            <span>
              {prompt.previousTotalUsed}/{prompt.previousTotalBudget}t
            </span>
            <span aria-hidden="true">·</span>
            <span>事件 {prompt.previousEventCount}</span>
            <span aria-hidden="true">·</span>
            <span>连续桥 {prompt.previousBridgeCount}</span>
          </div>
          {summaryText && (
            <div class="mg-roll-modal-summary-text" title={summaryText}>
              {summaryText}
            </div>
          )}
        </div>

        <label class="mg-roll-modal-remember">
          <input
            type="checkbox"
            checked={rememberMode}
            onChange={(e) => setRememberMode((e.target as HTMLInputElement).checked)}
          />
          <span>记住此选择，以后 Roll 不再询问</span>
        </label>

        <div class="mg-roll-modal-actions">
          <button
            type="button"
            class="mg-btn"
            onClick={() =>
              controller.resolveRollRecallChoice('rerun', {
                promptId: prompt.id,
                rememberMode,
              })
            }
          >
            重新调用记忆
          </button>
          <button
            ref={primaryButtonRef}
            type="button"
            class="mg-btn mg-btn--primary"
            onClick={() =>
              controller.resolveRollRecallChoice('reuse', {
                promptId: prompt.id,
                rememberMode,
              })
            }
          >
            保持上次记忆（快速）
          </button>
        </div>
      </div>
    </div>
  );
}

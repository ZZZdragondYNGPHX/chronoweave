import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-preact';
import type {
  ExtractionJobInfo,
  MemoGraphController,
  MemoToast,
  SimulationJobInfo,
} from '../../types';
import { JOB_STAGE_LABELS, SIM_JOB_STAGE_LABELS } from '../components/labels';

interface FloatingStatusLayerProps {
  workbenchOpen: boolean;
  activeJobs: ExtractionJobInfo[];
  simulationJob: SimulationJobInfo | null;
  toasts: MemoToast[];
  controller: MemoGraphController;
}

function renderToastIcon(level: MemoToast['level']) {
  if (level === 'success') {
    return <CheckCircle2 size={14} style={{ color: 'var(--mg-success)', flexShrink: 0 }} />;
  }
  if (level === 'warning') {
    return <AlertTriangle size={14} style={{ color: 'var(--mg-warning)', flexShrink: 0 }} />;
  }
  if (level === 'error') {
    return <AlertCircle size={14} style={{ color: 'var(--mg-danger)', flexShrink: 0 }} />;
  }
  return <Info size={14} style={{ color: 'var(--mg-entity)', flexShrink: 0 }} />;
}

export function FloatingStatusLayer({
  workbenchOpen,
  activeJobs,
  simulationJob,
  toasts,
  controller,
}: FloatingStatusLayerProps) {
  const primaryJob = activeJobs[0];
  const showExtractPill = !workbenchOpen && Boolean(primaryJob);
  const showSimPill = !workbenchOpen && Boolean(simulationJob);

  if (toasts.length === 0 && !showExtractPill && !showSimPill) {
    return null;
  }

  return (
    <div class="mg-floating-layer" aria-live="polite">
      {showExtractPill && primaryJob && (
        <button
          type="button"
          class="mg-job-pill"
          title="点击打开 ChronoWeave 查看抽取进度"
          onClick={() => {
            controller.setMemoryTab('chronicle');
            controller.openWorkbench('memory');
          }}
        >
          <span class="mg-pulse-dot" />
          <span class="mg-serif" style={{ fontWeight: 700 }}>
            ChronoWeave
          </span>
          <span class="mg-mono">#{primaryJob.floorId}</span>
          <span class="mg-hint">
            {JOB_STAGE_LABELS[primaryJob.stage] ?? '处理中'}
            {activeJobs.length > 1 ? ` (+${activeJobs.length - 1})` : ''}
          </span>
        </button>
      )}

      {showSimPill && simulationJob && (
        <button
          type="button"
          class="mg-job-pill mg-job-pill--sim"
          title="点击打开 ChronoWeave 查看世界推演进度"
          onClick={() => {
            controller.setSimulationTab('sandbox');
            controller.openWorkbench('simulation');
          }}
        >
          <span class="mg-pulse-dot mg-pulse-dot--sim" />
          <span class="mg-serif" style={{ fontWeight: 700 }}>
            ChronoWeave
          </span>
          <span class="mg-mono">推演 #{simulationJob.floorId}</span>
          <span class="mg-hint">
            {SIM_JOB_STAGE_LABELS[simulationJob.stage] ?? '推演中'}
          </span>
        </button>
      )}

      {toasts.map((toast) => (
        <div key={toast.id} class={`mg-toast mg-toast--${toast.level}`}>
          {renderToastIcon(toast.level)}
          <span class="mg-toast-message">{toast.message}</span>
          <button
            type="button"
            class="mg-toast-close"
            aria-label="关闭提示"
            onClick={() => controller.dismissToast(toast.id)}
          >
            <X size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

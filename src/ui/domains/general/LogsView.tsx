import type { DevLogEntry, MemoGraphController, MemoGraphSettings } from '../../../types';
import { DevLogsPanel } from '../../components/DevLogsPanel';

interface LogsViewProps {
  logs: DevLogEntry[];
  developer: MemoGraphSettings['developer'];
  controller: MemoGraphController;
}

export function LogsView({ logs, developer, controller }: LogsViewProps) {
  return (
    <div class="mg-page mg-page--narrow">
      <DevLogsPanel logs={logs} developer={developer} controller={controller} />
    </div>
  );
}

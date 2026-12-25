import { useEffect, useState } from 'react';
import type { BuildToolsStatus } from '../types/workbenchApi';
import { useWorkbenchState } from '../state/WorkbenchContext';

/** Java, Android SDK … on this PC: checked again for every project (null = still unknown). */
export function useBuildTools(): BuildToolsStatus | null {
  const { api, state } = useWorkbenchState();
  const project = state.config.projectPath;
  const [status, setStatus] = useState<BuildToolsStatus | null>(null);
  useEffect(() => {
    if (!api.buildTools) return;
    let alive = true;
    void api.buildTools('status').then((s) => alive && setStatus(s), () => undefined);
    const off = api.onBuildTools?.((s) => setStatus(s));
    return () => {
      alive = false;
      off?.();
    };
  }, [api, project]);
  return status;
}

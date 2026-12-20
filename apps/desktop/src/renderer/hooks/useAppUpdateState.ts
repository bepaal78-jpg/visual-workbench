import { useEffect, useState } from 'react';
import type { AppUpdateState } from '../types/workbenchApi';

export function useAppUpdateState(): AppUpdateState | null {
  const [state, setState] = useState<AppUpdateState | null>(null);

  useEffect(() => {
    const api = window.workbench;
    if (!api?.getUpdateState) return;
    let alive = true;
    void api.getUpdateState().then((s) => alive && setState(s), () => undefined);
    const off = api.onUpdateState?.((s) => setState(s));
    return () => {
      alive = false;
      off?.();
    };
  }, []);

  return state;
}

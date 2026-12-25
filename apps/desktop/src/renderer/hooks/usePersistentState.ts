import { useCallback, useEffect, useRef, useState } from 'react';

const PREFIX = 't3wb:';
const CHANGED = 'wb-persistent-state';

function read<T>(key: string, fallback: T): T {
  try {
    const raw = window.localStorage.getItem(PREFIX + key);
    return raw == null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

/**
 * UI-only preference persisted in localStorage (per renderer origin). Every component using the
 * same key shows the same value, in this window and in detached ones.
 */
export function usePersistentState<T>(key: string, fallback: T): [T, (next: T | ((prev: T) => T)) => void] {
  const [value, setValue] = useState<T>(() => read(key, fallback));
  const current = useRef(value);
  const fallbackRef = useRef(fallback);
  const self = useRef({});

  useEffect(() => {
    const reload = () => {
      const next = read(key, fallbackRef.current);
      if (JSON.stringify(next) === JSON.stringify(current.current)) return;
      current.current = next;
      setValue(next);
    };
    const onStorage = (e: StorageEvent) => {
      if (e.key === PREFIX + key) reload();
    };
    const onChanged = (e: Event) => {
      const detail = (e as CustomEvent<{ key: string; from: object }>).detail;
      if (detail.key === key && detail.from !== self.current) reload();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener(CHANGED, onChanged);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(CHANGED, onChanged);
    };
  }, [key]);

  const set = useCallback(
    (next: T | ((prev: T) => T)) => {
      const resolved = typeof next === 'function' ? (next as (prev: T) => T)(current.current) : next;
      if (Object.is(resolved, current.current)) return;
      current.current = resolved;
      setValue(resolved);
      try {
        window.localStorage.setItem(PREFIX + key, JSON.stringify(resolved));
      } catch {
        return; // storage unavailable – keep in memory only
      }
      window.dispatchEvent(new CustomEvent(CHANGED, { detail: { key, from: self.current } }));
    },
    [key],
  );
  return [value, set];
}

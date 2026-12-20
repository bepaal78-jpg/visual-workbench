import { useCallback, useLayoutEffect, useState } from 'react';

export interface ElementSize {
  width: number;
  height: number;
}

/**
 * Callback-ref based ResizeObserver hook. Works with conditionally rendered
 * elements because the observer re-attaches whenever the node changes.
 */
export function useElementSize<T extends HTMLElement>(): [(node: T | null) => void, ElementSize, T | null] {
  const [node, setNode] = useState<T | null>(null);
  const [size, setSize] = useState<ElementSize>({ width: 0, height: 0 });

  const ref = useCallback((el: T | null) => setNode(el), []);

  useLayoutEffect(() => {
    if (!node) return;
    const update = (width: number, height: number) =>
      setSize((prev) => (prev.width === width && prev.height === height ? prev : { width, height }));
    const rect = node.getBoundingClientRect();
    update(rect.width, rect.height);
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) update(entry.contentRect.width, entry.contentRect.height);
    });
    ro.observe(node);
    return () => ro.disconnect();
  }, [node]);

  return [ref, size, node];
}

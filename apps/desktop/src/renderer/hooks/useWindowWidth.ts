import { useEffect, useState } from 'react';

export interface WindowSize {
  width: number;
  height: number;
}

function read(): WindowSize {
  return typeof window === 'undefined' ? { width: 1920, height: 1080 } : { width: window.innerWidth, height: window.innerHeight };
}

/** Window size in CSS px, updated at most once per frame. */
export function useWindowSize(): WindowSize {
  const [size, setSize] = useState(read);
  useEffect(() => {
    let frame = 0;
    const onResize = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() =>
        setSize((prev) => {
          const next = read();
          return prev.width === next.width && prev.height === next.height ? prev : next;
        }),
      );
    };
    window.addEventListener('resize', onResize);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', onResize);
    };
  }, []);
  return size;
}

export function useWindowWidth(): number {
  return useWindowSize().width;
}

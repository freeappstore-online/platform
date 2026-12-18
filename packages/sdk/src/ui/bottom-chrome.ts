import { type RefObject, useLayoutEffect } from 'react';

/** Publish the visible strip height to descendants with fixed/sticky controls (#875). */
export function useStatusBarHeight(frameRef: RefObject<HTMLDivElement | null>, enabled: boolean) {
  useLayoutEffect(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const bar = enabled
      ? [...frame.children].find((child) => child.hasAttribute('data-fas-status-bar'))
      : null;
    const update = () => {
      const height = bar?.getBoundingClientRect().height ?? 0;
      frame.style.setProperty(
        '--fas-status-bar-height',
        `${Number.isFinite(height) && height > 0 ? height : 0}px`,
      );
    };
    update();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    if (bar) observer?.observe(bar);
    window.addEventListener('resize', update);
    window.addEventListener('orientationchange', update);
    window.visualViewport?.addEventListener('resize', update);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', update);
      window.removeEventListener('orientationchange', update);
      window.visualViewport?.removeEventListener('resize', update);
    };
  }, [frameRef, enabled]);
}

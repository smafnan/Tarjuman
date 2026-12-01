import { useLayoutEffect, type RefObject } from 'react';

/**
 * Keeps the end of a one-line text in view: when the text is longer than its box, the box is
 * scrolled to the end (the left end for right-to-left text), so the newest words show and the
 * beginning is what is cut off. The box does not scroll by itself; this only sets where it
 * rests, so appended words never animate. `data-clipped` tells the styles when to fade the
 * cut edge.
 *
 * The text's own width is watched too: a typeface that arrives after the first paint (the
 * Urdu one is large) changes how long the line is without changing the box.
 */
export function useEndAnchor(ref: RefObject<HTMLElement | null>, text: string, dir: 'ltr' | 'rtl'): void {
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const anchor = () => {
      const clipped = element.scrollWidth > element.clientWidth + 1;
      element.dataset.clipped = String(clipped);
      if (clipped) element.scrollLeft = dir === 'rtl' ? -element.scrollWidth : element.scrollWidth;
    };
    anchor();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(anchor);
    observer.observe(element);
    for (const child of Array.from(element.children)) observer.observe(child);
    return () => observer.disconnect();
  }, [ref, text, dir]);
}

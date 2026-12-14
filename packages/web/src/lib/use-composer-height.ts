import { useLayoutEffect } from 'react';
import type { RefObject } from 'react';

/** Measure rendered lines, including soft wrapping and restored drafts. */
export function useComposerHeight(ref: RefObject<HTMLTextAreaElement | null>, text: string, context: string): void {
  useLayoutEffect(() => {
    const field = ref.current;
    if (!field) return;
    let width = -1;
    const resize = (): void => {
      const viewport = window.visualViewport?.height ?? window.innerHeight;
      const maximum = Math.max(72, Math.min(240, Math.floor(viewport * 0.35)));
      field.style.maxHeight = `${maximum}px`;
      // Reset to the intrinsic height before measuring so removing text can
      // shrink the field even when its previous height hit the max-height.
      field.style.height = 'auto';
      const height = Math.min(maximum, Math.max(26, field.scrollHeight));
      field.style.height = `${height}px`;
      field.style.overflowY = field.scrollHeight > height + 1 ? 'auto' : 'hidden';
    };
    resize();
    const observer = new ResizeObserver(entries => {
      const next = entries[0]?.contentRect.width;
      if (next !== undefined && next !== width) { width = next; resize(); }
    });
    observer.observe(field);
    window.addEventListener('resize', resize);
    window.visualViewport?.addEventListener('resize', resize);
    return () => { observer.disconnect(); window.removeEventListener('resize', resize); window.visualViewport?.removeEventListener('resize', resize); };
  }, [ref, text, context]);
}

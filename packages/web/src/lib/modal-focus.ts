import { useLayoutEffect, useRef, type RefObject } from 'react';

/** Keep keyboard input on the active modal, then return to its opening control. */
export function useModalFocus(ref: RefObject<HTMLElement | null>, close: () => void, enabled = true, restore?: () => HTMLElement | null): void {
  const onClose = useRef(close); onClose.current = close;
  const fallback = useRef(restore); fallback.current = restore;
  const trigger = useRef<Element | null>(null);
  const wasOpen = useRef(false);
  if (enabled && !wasOpen.current && typeof document !== 'undefined') trigger.current = document.activeElement;
  wasOpen.current = enabled;
  useLayoutEffect(() => {
    if (!enabled) return;
    const dialog = ref.current;
    if (!dialog) return;
    const previous = trigger.current;
    const entries = (): HTMLElement[] => [...dialog.querySelectorAll<HTMLElement>(
      'a[href], area[href], button, input, select, textarea, iframe, object, embed, summary, audio[controls], video[controls], [contenteditable="true"], [tabindex]',
    )].filter(element => {
      if (element.tabIndex < 0 || element.matches(':disabled, [aria-disabled="true"]')
        || element.closest('[inert], [aria-hidden="true"]') !== null
        || element.getClientRects().length === 0) return false;
      const style = getComputedStyle(element);
      return style.visibility !== 'hidden' && style.visibility !== 'collapse' && style.display !== 'none';
    });
    const frame = requestAnimationFrame(() => { if (!dialog.contains(document.activeElement)) (entries()[0] ?? dialog).focus(); });
    const keydown = (event: KeyboardEvent): void => {
      const dialogs = [...document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]')].filter(element => {
        const style = getComputedStyle(element);
        return element.getClientRects().length > 0 && style.display !== 'none'
          && style.visibility !== 'hidden' && style.visibility !== 'collapse'
          && element.closest('[inert], [aria-hidden="true"]') === null;
      });
      if (dialogs.at(-1) !== dialog) return;
      if (event.isComposing || event.keyCode === 229) {
        if (event.key === 'Escape') event.stopPropagation();
        return;
      }
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose.current(); return; }
      if (event.key !== 'Tab') return;
      const all = entries(), first = all[0], last = all.at(-1);
      if (!first) { event.preventDefault(); dialog.focus(); return; }
      if (!dialog.contains(document.activeElement) || document.activeElement === dialog
        || event.shiftKey && document.activeElement === first || !event.shiftKey && document.activeElement === last) {
        event.preventDefault(); (event.shiftKey ? last : first)?.focus();
      }
    };
    document.addEventListener('keydown', keydown, true);
    return () => {
      cancelAnimationFrame(frame); document.removeEventListener('keydown', keydown, true);
      const target = previous instanceof HTMLElement && previous.isConnected && previous !== document.body ? previous : fallback.current?.();
      target?.focus({ preventScroll: true });
    };
  }, [enabled, ref]);
}

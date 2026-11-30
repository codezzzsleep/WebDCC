import { useLayoutEffect, useRef, type RefObject } from 'react';

/** Shared keyboard behavior for the input toolbar's native settings menus. */
export function useMenuNavigation<T extends string>(barRef: RefObject<HTMLDivElement | null>, menu: T | null, setMenu: (menu: T | null) => void) {
  const opener = useRef<HTMLElement | null>(null);
  const close = () => {
    setMenu(null);
    requestAnimationFrame(() => { if (opener.current?.isConnected) opener.current.focus(); });
  };
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (!bar || menu === null) return;
    const trigger = bar.querySelector<HTMLElement>('[aria-haspopup="menu"][aria-expanded="true"]');
    if (trigger) opener.current = trigger;
    const panel = bar.querySelector<HTMLElement>('[role="menu"]');
    const choices = () => [...(panel?.querySelectorAll<HTMLButtonElement>('[role^="menuitem"]:not(:disabled)') ?? [])];
    const search = panel?.querySelector<HTMLElement>('[data-menu-search]');
    // Opening a menu on a touch device should not summon the software keyboard.
    (search && matchMedia('(pointer: coarse)').matches ? trigger : search ?? panel?.querySelector<HTMLElement>('[aria-checked="true"]:not(:disabled)') ?? choices()[0])?.focus();
    const key = (event: KeyboardEvent) => {
      if (event.isComposing || !bar.contains(event.target as Node)) return;
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); return; }
      if (event.key === 'Tab') { opener.current?.focus(); setMenu(null); return; }
      const target = event.target as HTMLElement;
      const editing = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
      if (['ArrowLeft', 'ArrowRight'].includes(event.key) && !editing && panel?.hasAttribute('data-testid') && panel.dataset['testid'] === 'model-settings-panel') {
        const section = panel.querySelector<HTMLButtonElement>(`[data-menu-section]:${event.key === 'ArrowLeft' ? 'first-child' : 'last-child'}`);
        if (section) { event.preventDefault(); section.click(); }
        return;
      }
      const items = choices();
      if (editing && event.key === 'Enter' && target.hasAttribute('data-menu-search')) { event.preventDefault(); items[0]?.click(); return; }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key) || editing && ['Home', 'End'].includes(event.key)) return;
      if (!panel?.contains(target) && target !== trigger || !items.length) return;
      event.preventDefault();
      const at = items.indexOf(target as HTMLButtonElement);
      const index = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
        : event.key === 'ArrowDown' ? (at + 1) % items.length : (at < 0 ? items.length : at) - 1;
      items[(index + items.length) % items.length]?.focus();
    };
    bar.addEventListener('keydown', key);
    return () => bar.removeEventListener('keydown', key);
  }, [barRef, menu]);
  return close;
}

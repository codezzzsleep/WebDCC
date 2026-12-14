import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { store, type SessionMeta } from '../lib/store.js';
import { Icon } from './Icon.js';

/** Both conversation entry points operate on the same durable session state. */
export function SessionActionItems({ session, onSelect }: { session: SessionMeta; onSelect: () => void }): React.ReactElement {
  return <>
    <button type="button" role="menuitem" className="menu-item" onClick={() => { store.setPinned(session.id, !session.pinned); onSelect(); }}>
      <Icon name="pin" />{session.pinned ? '取消置顶会话' : '置顶会话'}
    </button>
    <button type="button" role="menuitem" className="menu-item" onClick={() => { store.archive(session.id, !session.archived); onSelect(); }}>
      <Icon name="archive" />{session.archived ? '恢复会话' : '归档会话'}
    </button>
  </>;
}

export function SessionRowMenu({ session }: { session: SessionMeta }): React.ReactElement {
  const trigger = useRef<HTMLButtonElement>(null), menu = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number }>();
  const close = (): void => { setPosition(undefined); trigger.current?.focus({ preventScroll: true }); };
  useEffect(() => {
    if (!position) return;
    menu.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus();
    const outside = (event: PointerEvent): void => {
      if (!menu.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setPosition(undefined);
    };
    const resize = (): void => setPosition(undefined);
    document.addEventListener('pointerdown', outside);
    document.addEventListener('scroll', resize, true);
    window.addEventListener('resize', resize);
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('scroll', resize, true); window.removeEventListener('resize', resize); };
  }, [position]);
  useLayoutEffect(() => {
    if (!position || !menu.current) return;
    const bounds = menu.current.getBoundingClientRect();
    const left = Math.max(8, Math.min(position.left, window.innerWidth - bounds.width - 8));
    const top = Math.max(8, Math.min(position.top, window.innerHeight - bounds.height - 8));
    if (left !== position.left || top !== position.top) setPosition({ left, top });
  }, [position]);
  return <>
    <button ref={trigger} type="button" className="icon-btn session-row-more" aria-label={`管理会话 ${session.title ?? '新会话'}`} title="会话操作"
      aria-haspopup="menu" aria-expanded={position !== undefined} aria-controls={position ? `session-menu-${session.id}` : undefined}
      onClick={() => {
        if (position) { close(); return; }
        const rect = trigger.current!.getBoundingClientRect();
        setPosition({ left: Math.max(8, Math.min(rect.right - 184, window.innerWidth - 192)), top: Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - 104)) });
      }}><Icon name="more" size={15} /></button>
    {position ? createPortal(<div ref={menu} id={`session-menu-${session.id}`} className="menu session-row-actions" role="menu" aria-label={`会话操作 ${session.title ?? '新会话'}`}
      style={{ left: position.left, top: position.top, maxHeight: 'calc(100dvh - 16px)', overflowY: 'auto' }} onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
        if (event.key === 'Tab') close();
        if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
          event.preventDefault();
          const items = [...menu.current!.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
          const index = items.indexOf(document.activeElement as HTMLButtonElement);
          items[event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
        }
      }}><SessionActionItems session={session} onSelect={close} /></div>, document.body) : null}
  </>;
}

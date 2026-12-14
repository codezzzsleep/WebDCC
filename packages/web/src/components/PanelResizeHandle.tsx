import { useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import './PanelResizeHandle.css';

type Panel = 'sidebar' | 'info' | 'dock' | 'artifacts';
type Range = { min: number; max: number; now: number };

/** Resize the adjacent column without rerendering its conversation on every move. */
export function PanelResizeHandle({ panel, label }: { panel: Panel; label: string }): React.ReactElement {
  const ref = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState<Range>({ min: 0, max: 0, now: 0 });
  const controls = useRef<{ start: (event: PointerEvent<HTMLDivElement>) => void; move: (event: PointerEvent<HTMLDivElement>) => void;
    finish: (pointerId?: number) => void; key: (event: KeyboardEvent<HTMLDivElement>) => void; reset: () => void } | null>(null);

  useLayoutEffect(() => {
    const handle = ref.current;
    const target = panel === 'sidebar' ? handle?.previousElementSibling : handle?.nextElementSibling;
    const parent = handle?.parentElement;
    if (!handle || !(target instanceof HTMLElement) || !parent) return;
    target.id ||= `resizable-${panel}`;
    handle.setAttribute('aria-controls', target.id);
    const storageKey = `wdcc:panel-width:v1:${panel}`;
    const direction = panel === 'sidebar' ? 1 : -1;
    const minimumViewport = panel === 'sidebar' ? 768 : 1024;
    let preferred: number | undefined;
    try { const saved = Number(localStorage.getItem(storageKey)); if (Number.isFinite(saved) && saved > 0) preferred = saved; } catch { /* Resizing also works without storage. */ }
    let drag: { pointerId: number; x: number; width: number } | undefined;
    let limits: Range = { min: 0, max: 0, now: 0 };
    const bounds = (): { min: number; max: number } => {
      const style = getComputedStyle(target);
      const space = parent.clientWidth - handle.getBoundingClientRect().width;
      const max = Math.max(0, Math.floor(panel === 'sidebar' ? Math.min(parent.clientWidth * 0.4, space - 320)
        : space - 320 - parseFloat(style.marginLeft) - parseFloat(style.marginRight)));
      return { min: Math.min(panel === 'sidebar' ? 200 : 240, max), max };
    };
    const apply = (value: number): void => {
      const { min, max } = bounds();
      const now = Math.round(Math.max(min, Math.min(max, value)));
      target.style.setProperty('--panel-width', `${now}px`);
      limits = { min, max, now };
      setRange(limits);
    };
    const save = (): void => {
      try {
        if (preferred === undefined) localStorage.removeItem(storageKey);
        else localStorage.setItem(storageKey, String(preferred));
      } catch { /* Keep the width for this page when storage is unavailable. */ }
    };
    const sync = (): void => {
      if (window.innerWidth < minimumViewport) { finish(); target.style.removeProperty('--panel-width'); setRange({ min: 0, max: 0, now: 0 }); return; }
      if (target.getClientRects().length === 0) return;
      const { min, max } = bounds();
      if (preferred === undefined) target.style.removeProperty('--panel-width');
      else { preferred = Math.round(Math.max(min, Math.min(max, preferred))); save(); }
      apply(preferred ?? target.getBoundingClientRect().width);
    };
    const finish = (pointerId?: number): void => {
      if (!drag || pointerId !== undefined && drag.pointerId !== pointerId) return;
      const capturedId = drag.pointerId; drag = undefined;
      document.documentElement.classList.remove('panel-resizing');
      if (handle.hasPointerCapture(capturedId)) handle.releasePointerCapture(capturedId);
      save();
    };
    controls.current = {
      start(event) {
        if (event.button !== 0 || !event.isPrimary || window.innerWidth < minimumViewport) return;
        event.preventDefault(); handle.focus();
        drag = { pointerId: event.pointerId, x: event.clientX, width: target.getBoundingClientRect().width };
        handle.setPointerCapture(event.pointerId);
        document.documentElement.classList.add('panel-resizing');
      },
      move(event) {
        if (!drag || drag.pointerId !== event.pointerId) return;
        apply(drag.width + direction * (event.clientX - drag.x));
        preferred = limits.now;
      },
      finish,
      key(event) {
        const step = event.shiftKey ? 40 : 10;
        const value = event.key === 'ArrowLeft' ? limits.now - direction * step : event.key === 'ArrowRight' ? limits.now + direction * step
          : event.key === 'Home' ? limits.min : event.key === 'End' ? limits.max : undefined;
        if (value === undefined) return;
        event.preventDefault(); apply(value); preferred = limits.now; save();
      },
      reset() { finish(); preferred = undefined; save(); sync(); },
    };
    const observer = new ResizeObserver(sync);
    observer.observe(parent);
    window.addEventListener('resize', sync);
    const onBlur = (): void => finish();
    window.addEventListener('blur', onBlur);
    sync();
    return () => {
      finish(); observer.disconnect(); window.removeEventListener('resize', sync); window.removeEventListener('blur', onBlur);
      controls.current = null;
    };
  }, [panel]);

  return <div ref={ref} className={`panel-resize panel-resize-${panel}`} role="separator" tabIndex={0} aria-label={label}
    aria-orientation="vertical" aria-valuemin={range.min} aria-valuemax={range.max} aria-valuenow={range.now}
    aria-valuetext={`${range.now} 像素`} title="拖动调整宽度；方向键微调；双击恢复默认宽度" data-testid={`resize-${panel}`}
    onPointerDown={event => controls.current?.start(event)} onPointerMove={event => controls.current?.move(event)}
    onPointerUp={event => controls.current?.finish(event.pointerId)} onPointerCancel={event => controls.current?.finish(event.pointerId)} onLostPointerCapture={event => controls.current?.finish(event.pointerId)}
    onKeyDown={event => controls.current?.key(event)} onDoubleClick={() => controls.current?.reset()} />;
}

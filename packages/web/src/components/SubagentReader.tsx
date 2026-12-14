import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { SubagentSelection } from '../lib/subagent-navigation.js';

export type SubagentTab = 'result' | 'process' | 'raw';
export const subagentPreview = (text: string): string => text.replace(/^#+\s*/gm, '').replace(/[*`]/g, '').replace(/\s+/g, ' ').trim().slice(0, 180);
const tabs = [{ id: 'result', label: '结果' }, { id: 'process', label: '过程' }, { id: 'raw', label: '原生记录' }] as const;

/** Keep the overview and each child's reading position independent. */
export function useSubagentReader(storageKey: string, request?: SubagentSelection) {
  const ref = useRef<HTMLElement>(null);
  const [selection, setSelection] = useState<{ storageKey: string; id?: string }>(() => {
    try { return { storageKey, id: sessionStorage.getItem(storageKey) ?? undefined }; } catch { return { storageKey }; }
  });
  const selectedId = selection.storageKey === storageKey ? selection.id : undefined;
  const [tab, setTab] = useState<SubagentTab>('result');
  const positions = useRef(new Map<string, number>());
  const positionKey = JSON.stringify([storageKey, selectedId ?? null, tab]);
  const remember = (): void => {
    const area = ref.current?.closest<HTMLElement>('.agent-side-content');
    if (area) positions.current.set(positionKey, area.scrollTop);
  };
  useLayoutEffect(() => {
    const area = ref.current?.closest<HTMLElement>('.agent-side-content');
    if (!area) return;
    area.scrollTop = positions.current.get(positionKey) ?? 0;
    const save = (): void => { positions.current.set(positionKey, area.scrollTop); };
    area.addEventListener('scroll', save);
    return () => { area.removeEventListener('scroll', save); };
  }, [positionKey]);
  useEffect(() => {
    if (selection.storageKey === storageKey) return;
    let id: string | undefined;
    try { id = sessionStorage.getItem(storageKey) ?? undefined; } catch { /* Selection remains usable without storage. */ }
    setSelection({ storageKey, id });
    setTab('result');
  }, [storageKey, selection.storageKey]);
  useEffect(() => {
    if (!request) return;
    remember(); setSelection({ storageKey, id: request.key }); setTab('result');
    const frame = requestAnimationFrame(() => ref.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [storageKey, request?.key, request?.revision]);
  useEffect(() => {
    if (selection.storageKey !== storageKey) return;
    try { if (selectedId === undefined) sessionStorage.removeItem(storageKey); else sessionStorage.setItem(storageKey, selectedId); } catch { /* Reading still works without storage. */ }
  }, [storageKey, selection, selectedId]);
  const select = (id?: string): void => {
    remember(); setSelection({ storageKey, id }); setTab('result');
    requestAnimationFrame(() => {
      const rows = ref.current?.querySelectorAll<HTMLElement>('[data-reader-key]');
      const row = [...rows ?? []].find(element => element.dataset['readerKey'] === (id ?? selectedId));
      const target = id === undefined ? row?.querySelector<HTMLElement>('summary') : ref.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      target?.focus({ preventScroll: true });
      if (id === undefined) target?.scrollIntoView({ block: 'nearest' });
    });
  };
  const changeTab = (value: SubagentTab): void => { remember(); setTab(value); };
  const reconcile = (validIds: ReadonlySet<string>): void => {
    if (selectedId !== undefined && !validIds.has(selectedId)) select();
  };
  return { ref, selectedId, tab, setTab: changeTab, select, reconcile };
}

export function SubagentTabs({ value, onChange, children }: { value: SubagentTab; onChange: (tab: SubagentTab) => void; children: (tab: SubagentTab) => React.ReactNode }): React.ReactElement {
  const id = useId();
  return <>
    <div className="subagent-reader-tabs" role="tablist" aria-label="子任务内容">
      {tabs.map((tab, index) => <button type="button" role="tab" key={tab.id} id={`${id}-${tab.id}`} aria-controls={`${id}-panel-${tab.id}`}
        aria-selected={value === tab.id} tabIndex={value === tab.id ? 0 : -1} onClick={() => onChange(tab.id)} onKeyDown={event => {
          const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length
            : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : undefined;
          if (next === undefined) return;
          event.preventDefault(); onChange(tabs[next]!.id); document.getElementById(`${id}-${tabs[next]!.id}`)?.focus();
        }}>{tab.label}</button>)}
    </div>
    {tabs.map(tab => <div key={tab.id} id={`${id}-panel-${tab.id}`} role="tabpanel" aria-labelledby={`${id}-${tab.id}`} hidden={value !== tab.id} tabIndex={0} className="subagent-reader-page">{value === tab.id ? children(tab.id) : null}</div>)}
  </>;
}

export const subagentGroups = ['进行中', '待确认', '失败', '已结束', '已完成'] as const;
export function subagentGroup(status: string): typeof subagentGroups[number] {
  if (['running', 'waiting', 'pending', 'pendingInit', 'paused'].includes(status)) return '进行中';
  if (status === 'completed') return '已完成';
  if (['failed', 'errored'].includes(status)) return '失败';
  if (['interrupted', 'stopped', 'shutdown'].includes(status)) return '已结束';
  return '待确认';
}

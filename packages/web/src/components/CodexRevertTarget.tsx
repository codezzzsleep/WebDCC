import { useState } from 'react';
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
export function CodexRevertTarget({ value, catalog, disabled, onChange }: {
  value: string; catalog: unknown; disabled: boolean; onChange: (value: string) => void;
}): React.ReactElement {
  const [selected, setSelected] = useState(value);
  const source = object(object(catalog)['revertTurns']); const page = object(source['value']);
  const turns = Array.isArray(page['data']) ? page['data'].map(object).filter(turn => typeof turn['id'] === 'string') : [];
  return <fieldset disabled={disabled || source['available'] !== true}>
    <legend>回退目标</legend>
    {source['available'] !== true ? <p>原生轮次目录不可读，请刷新原生能力。</p> : <>
      <label>从此轮次之前保留对话<select className="text-input" value={selected} required onChange={event => { setSelected(event.target.value); onChange(''); }}>
        <option value="">请选择原生轮次</option>
        {turns.map(turn => <option key={String(turn['id'])} value={String(turn['id'])}>{String(turn['id'])} · {String(turn['status'] ?? '状态未提供')}</option>)}
      </select></label>
      {page['nextCursor'] ? <p>此目录展示最近 100 轮；更早轮次请通过原生页面查看。</p> : null}
      <p>选中轮次及其后所有轮次将从原生对话中移除。本地文件、命令和外部操作不会回滚；原 Web 记录保留在历史视图。</p>
      <label><input type="checkbox" required checked={!!value && value === selected} disabled={!selected} onChange={event => onChange(event.target.checked ? selected : '')} />
        我确认回退到选中轮次之前，并保留文件当前状态</label>
    </>}
  </fieldset>;
}

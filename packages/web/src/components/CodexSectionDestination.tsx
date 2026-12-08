const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
export function CodexSectionDestination({ value, catalog, nativeId, current, disabled, onChange }: {
  value: string; catalog: unknown; nativeId: string; current: unknown; disabled: boolean; onChange: (value: string) => void;
}): React.ReactElement {
  let destination: Record<string, unknown> = {};
  try { destination = object(JSON.parse(value)); } catch { /* No choice yet. */ }
  const source = object(object(catalog)['sectionThreads']); const page = object(source['value']);
  const threads = Array.isArray(page['data']) ? page['data'].map(object) : [];
  const sections = new Map(threads.flatMap(thread => {
    const section = object(thread['section']); return typeof section['id'] === 'string' && typeof section['name'] === 'string' ? [[section['id'], section['name']] as const] : [];
  }));
  const selected = destination['sectionId'] === null ? '__none__' : String(destination['sectionId'] ?? '');
  return <fieldset disabled={disabled}>
    <legend>原生分组</legend>
    <p>当前分组：{typeof object(current)['name'] === 'string' ? String(object(current)['name']) : '未分组'}</p>
    <label>移动到<select className="text-input" value={selected} required onChange={event => onChange(JSON.stringify({ sectionId: event.target.value === '__none__' ? null : event.target.value }))}>
      <option value="">请选择</option><option value="__none__">移出分组</option>
      {[...sections].map(([id, name]) => <option value={id} key={id}>{name}</option>)}
    </select></label>
    {destination['sectionId'] !== null && typeof destination['sectionId'] === 'string' ? <label>在分组内排在<select className="text-input" value={String(destination['beforeThreadId'] ?? '')}
      onChange={event => onChange(JSON.stringify({ sectionId: destination['sectionId'], ...(event.target.value ? { beforeThreadId: event.target.value } : {}) }))}>
      <option value="">末尾</option>{threads.filter(thread => thread['id'] !== nativeId && object(thread['section'])['id'] === destination['sectionId']).map(thread =>
        <option key={String(thread['id'])} value={String(thread['id'])}>{String(thread['name'] ?? thread['preview'] ?? thread['id'])} 之前</option>)}
    </select></label> : null}
    <p>分组选项来自当前工作区原生目录最近 100 个会话。未出现在本页的分组或空分组请使用原生 CLI；此处不创建分组。</p>
    {source['available'] !== true ? <p role="status">分组目录暂不可读；仍可请求移出当前分组。</p> : page['nextCursor'] ? <p>原生目录还有更多页。</p> : null}
  </fieldset>;
}

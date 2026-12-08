const fields = [{ key: 'sha', label: 'Commit' }, { key: 'branch', label: '分支' }, { key: 'originUrl', label: '远程地址' }] as const;
function object(value: unknown): Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }

/** Omission, null and replacement have distinct native patch semantics. */
export function CodexGitMetadataEditor({ value, current, disabled, onChange }: {
  value: string; current: unknown; disabled: boolean; onChange: (value: string) => void;
}): React.ReactElement {
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { parsed = {}; }
  const patch = object(parsed);
  const observed = object(current);
  const clearAll = parsed === null;
  return <fieldset disabled={disabled}>
    <legend>会话 Git 元数据</legend>
    <p>选择至少一个字段进行修改或清空。这些字段描述会话保存的 Git 信息。</p>
    <label><input type="checkbox" checked={clearAll} onChange={event => onChange(event.target.checked ? 'null' : '{}')} />清空全部 Git 元数据</label>
    {!clearAll ? fields.map(({ key, label }) => {
      const mode = patch[key] === undefined ? 'keep' : patch[key] === null ? 'clear' : 'replace';
      return <div key={key}>
        <label>{label}<select className="text-input" value={mode} onChange={event => {
          const next = { ...patch };
          if (event.target.value === 'keep') delete next[key];
          else next[key] = event.target.value === 'clear' ? null : '';
          onChange(JSON.stringify(next));
        }}><option value="keep">保留当前值</option><option value="clear">清空</option><option value="replace">修改</option></select></label>
        <p>当前值：{typeof observed[key] === 'string' ? String(observed[key]) : '未设置'}</p>
        {mode === 'replace' ? <label>新的{label}<input className="text-input" value={String(patch[key])} required maxLength={16_384}
          onChange={event => onChange(JSON.stringify({ ...patch, [key]: event.target.value }))} /></label> : null}
      </div>;
    }) : null}
  </fieldset>;
}

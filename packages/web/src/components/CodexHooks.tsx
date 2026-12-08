const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): string => typeof value === 'string' ? value : '未提供';

/** Read-only native metadata. Opening this view never changes or trusts a hook. */
export function CodexHooks({ discovery }: { discovery: unknown }): React.ReactElement {
  const catalog = object(discovery);
  if (catalog['available'] !== true) return <details data-testid="codex-hooks"><summary>当前会话 Hooks</summary>
    <p role="status">{text(catalog['reason'])}；当前 Hooks 状态未确认。</p>
  </details>;
  const data = object(catalog['value'])['data'];
  if (!Array.isArray(data)) return <details data-testid="codex-hooks"><summary>当前会话 Hooks</summary><p role="status">原生目录不完整，Hooks 状态未确认。</p></details>;
  const entries = data.map(object);
  const count = entries.reduce((total, entry) => total + (Array.isArray(entry['hooks']) ? entry['hooks'].length : 0), 0);
  return <details data-testid="codex-hooks">
    <summary>当前会话 Hooks（{count}）</summary>
    <p>来自当前已连接原生会话的目录；仅查看，不执行、启用或信任 Hooks。刷新原生状态可重新读取。</p>
    {entries.length === 0 ? <p>原生返回空目录。</p> : entries.map((entry, index) => <section key={`${text(entry['cwd'])}:${index}`}>
      <h4>{text(entry['cwd'])}</h4>
      {Array.isArray(entry['warnings']) ? entry['warnings'].map((warning, i) => <p role="status" key={`warning:${i}`}>{text(warning)}</p>) : null}
      {Array.isArray(entry['errors']) ? entry['errors'].map((value, i) => {
        const error = object(value); return <p role="alert" key={`error:${i}`}>{text(error['path'])}：{text(error['message'])}</p>;
      }) : null}
      {Array.isArray(entry['hooks']) && entry['hooks'].length === 0 ? <p>此目录未返回 Hook。</p> : null}
      {Array.isArray(entry['hooks']) ? entry['hooks'].map((value, i) => {
        const hook = object(value);
        return <details key={`${text(hook['key'])}:${i}`}>
          <summary>{text(hook['eventName'])} · {hook['enabled'] === true ? '已启用' : hook['enabled'] === false ? '未启用' : '启用状态未提供'} · {text(hook['handlerType'])}</summary>
          <dl>
            <dt>来源</dt><dd>{text(hook['source'])} · {text(hook['sourcePath'])}</dd>
            <dt>匹配器</dt><dd>{hook['matcher'] === null ? '未限制' : text(hook['matcher'])}</dd>
            <dt>信任状态</dt><dd>{text(hook['trustStatus'])}</dd>
            <dt>托管配置</dt><dd>{hook['isManaged'] === true ? '是' : hook['isManaged'] === false ? '否' : '未提供'}</dd>
            {typeof hook['pluginId'] === 'string' ? <><dt>插件</dt><dd>{hook['pluginId']}</dd></> : null}
            {typeof hook['environmentId'] === 'string' ? <><dt>原生环境</dt><dd>{hook['environmentId']}</dd></> : null}
          </dl>
        </details>;
      }) : null}
    </section>)}
  </details>;
}

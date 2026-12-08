const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const owns = (value: unknown, key: string): boolean => Object.prototype.hasOwnProperty.call(object(value), key);
function hasPath(value: unknown, path: string[]): boolean {
  if (path.length === 0) return value !== undefined;
  let current = value;
  for (const key of path) { if (!owns(current, key)) return false; current = object(current)[key]; }
  return true;
}
function atPath(value: unknown, path: string[]): unknown { return path.reduce<unknown>((current, key) => object(current)[key], value); }
function valueText(value: unknown): string {
  if (value === undefined) return '未提供';
  if (Array.isArray(value)) return `数组（${value.length} 项）`;
  if (value !== null && typeof value === 'object') return '对象';
  const text = JSON.stringify(value) ?? '未提供';
  return text.length > 240 ? `${text.slice(0, 240)}…` : text;
}
interface Field { path: string[]; secret: boolean }
function fields(value: unknown, secretPaths: string[][]): { entries: Field[]; limited: boolean } {
  const entries: Field[] = []; let limited = false;
  const visit = (current: unknown, path: string[]): void => {
    if (entries.length >= 200) { limited = true; return; }
    const secret = secretPaths.some(secretPath => secretPath.length <= path.length && secretPath.every((key, index) => key === path[index]));
    const keys = Object.keys(object(current));
    if (!secret && !Array.isArray(current) && keys.length && path.length < 8) {
      for (const key of keys) {
        if (entries.length >= 200) { limited = true; break; }
        visit(object(current)[key], [...path, key]);
      }
    } else entries.push({ path, secret });
  };
  visit(value, []);
  // Native removes secret values; retain their configured state without
  // depending on a matching leaf in the redacted effective value.
  for (const path of secretPaths) if (!entries.some(field => JSON.stringify(field.path) === JSON.stringify(path))) {
    if (entries.length < 200) entries.push({ path, secret: true }); else limited = true;
  }
  return { entries, limited };
}

/** settings/describe exposes resolved/defaulted layers, not a named profile identity. */
export function DshSettingsProvenance({ settings }: { settings: unknown }): React.ReactElement {
  const description = object(settings);
  const namespaces = Array.isArray(description['namespaces']) ? description['namespaces'].map(object) : [];
  if (description['unavailable'] === true || !Array.isArray(description['namespaces'])) return <p role="status">Host 设置来源暂时不可读，请重新读取原生能力。</p>;
  return <details><summary>Host 设置与覆盖来源</summary>
    <p>显示当前 Host/profile 的解析设置。会话实际模型以原生会话回读为准。</p>
    <p>Host 写入：{description['writable'] === true ? '允许' : description['writable'] === false ? '只读' : '未确认'} · 配置文档：{description['hasDocument'] === true ? '原生持有' : description['hasDocument'] === false ? '原生未提供' : '未确认'}</p>
    {namespaces.length === 0 ? <p>当前 Host 未公布设置命名空间。</p> : namespaces.map((namespace, index) => {
      const secrets = Array.isArray(namespace['secrets']) ? namespace['secrets'].map(object).filter(secret =>
        Array.isArray(secret['path']) && secret['path'].every(key => typeof key === 'string')) : [];
      const secretPaths = secrets.map(secret => secret['path'] as string[]);
      const listed = fields(namespace['value'], secretPaths);
      return <details key={`${String(namespace['ns'])}:${index}`}><summary>{String(namespace['ns'] ?? '未命名设置')} · 版本 {String(namespace['revision'] ?? '未确认')}</summary>
        <p>{namespace['applies'] === 'live' ? '原生声明修改实时应用。' : '原生未说明应用时机或重启要求。'}
          此处提供只读来源视图，完整配置可进入下方 DSH 原生页面。</p>
        <div style={{ overflowX: 'auto' }}><table><caption>字段的基础层、用户覆盖和解析值</caption>
          <thead><tr><th scope="col">字段</th><th scope="col">基础层（含默认值）</th><th scope="col">用户层</th><th scope="col">解析值</th><th scope="col">覆盖来源</th></tr></thead>
          <tbody>{listed.entries.map(field => {
            const key = JSON.stringify(field.path);
            const user = hasPath(namespace['user'], field.path);
            const base = hasPath(namespace['base'], field.path);
            const secret = secrets.find(item => JSON.stringify(item['path']) === key);
            return <tr key={key}>
              <th scope="row" style={{ overflowWrap: 'anywhere' }}>{field.path.length ? field.path.join(' / ') : '整个命名空间'}</th>
              {['base', 'user', 'value'].map(layer => <td key={layer} style={{ overflowWrap: 'anywhere' }}>{field.secret ? '已隐藏' : valueText(atPath(namespace[layer], field.path))}</td>)}
              <td>{field.secret ? secret?.['set'] === true ? '秘密字段已配置' : secret?.['set'] === false ? '秘密字段未配置' : '秘密字段状态未提供'
                : user ? '用户覆盖' : base ? '基础层（含默认值）' : '原生未提供来源'}</td>
            </tr>;
          })}</tbody>
        </table></div>
        {listed.limited ? <p>当前展示前 200 项；完整设置请查看原生页面。</p> : null}
      </details>;
    })}
  </details>;
}

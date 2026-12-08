const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
export function CodexNativeQueue({ value }: { value: unknown }): React.ReactElement {
  const queue = object(value);
  const changed = typeof queue['lastChangedAt'] === 'string' ? new Date(queue['lastChangedAt']) : undefined;
  return <details><summary>Codex 原生队列</summary>
    <p>{queue['status'] === 'unavailable-in-api' ? '当前协议没有读取原生队列内容或编辑原生队列的接口。' : '原生队列读取能力尚未确认。'}</p>
    <p>{changed !== undefined && Number.isFinite(changed.getTime()) ? `当前连接最近收到原生队列变更：${changed.toLocaleString()}` : '当前连接尚未观察到原生队列变更通知。'}</p>
    <p>通知不包含队列条目或数量，无法据此判断队列为空。原生队列内容请在下方原生 CLI 查看；WebDCC 的待发送队列独立显示。</p>
  </details>;
}

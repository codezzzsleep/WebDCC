import type { EventData } from '@webdcc/protocol';
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const states: Record<EventData['tool.call']['status'], string> = {
  running: '运行中', completed: '原生报告成功', failed: '原生报告错误', stopped: '原生报告取消',
  paused: '暂停', pending: '待执行', unknown: '状态待确认',
};
export function ClaudeHookCard({ data }: { data: EventData['tool.call'] }): React.ReactElement {
  const input = object(data.input); const output = object(data.output);
  return <details className="subagent-source" open={data.status === 'failed'}>
    <summary>Hook · {data.label ?? '原生 Hook'} · {states[data.status]}</summary>
    <p>事件：{String(input['hookEvent'] ?? '原生未提供')} · 来源：{String(input['source'] ?? '原生未提供')}</p>
    {typeof output['exitCode'] === 'number' ? <p>退出码：{output['exitCode']}</p> : null}
    {(['stdout', 'stderr', 'output'] as const).map(field => typeof output[field] === 'string' && output[field] !== '' ? <div key={field}>
      <strong>{field === 'output' ? '原生输出' : field}</strong><pre className="output">{String(output[field])}</pre>
    </div> : null)}
    <p>原生 Hook ID：<code>{String(input['hookId'] ?? '原生未提供')}</code></p>
  </details>;
}

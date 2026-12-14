import type { LiveItem } from '@webdcc/protocol';

/** Display original mapped data without live animations or executable actions. */
export function RecoveredHotItem({ item }: { item: LiveItem }): React.ReactElement {
  const data = item.data as { text?: string; command?: string; outputTail?: string };
  return <div className="step-row" data-testid="recovered-hot-item" data-item-key={item.itemKey}>
    <div className="step-line"><span className="label">观测已丢失 · 已保留的输出</span>{data.command === undefined ? null : <span className="detail">{data.command}</span>}</div>
    {data.text === undefined ? null : <pre className="output">{data.text}</pre>}
    {data.outputTail === undefined ? null : <pre className="output">{data.outputTail}</pre>}
    <details><summary>查看已保留内容</summary><pre className="output">{JSON.stringify(item.data, null, 2)}</pre></details>
  </div>;
}

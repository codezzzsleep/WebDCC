import { codexNativeToolStatus, codexNativeToolStatusLabel, type CodexChildItem as ChildItem, type EventData } from '@webdcc/protocol';
import { Markdown } from './Markdown.js';

export function CodexChildItem({ item }: { item: ChildItem }): React.ReactElement {
  const text = 'text' in item.data && typeof item.data.text === 'string' ? item.data.text : '';
  const label = item.kind === 'reasoning' ? '思考' : item.kind === 'plan' ? '计划' : item.kind === 'file.change' ? '文件改动' : item.kind === 'file.read' ? '读取文件' : '工具调用';
  const tool = item.kind === 'tool.call' ? item.data as EventData['tool.call'] : undefined;
  return <details className="subagent-source" open={item.incomplete === true}>
    <summary>{label}{tool === undefined ? '' : ` · ${tool.label ?? tool.name} · ${codexNativeToolStatusLabel(codexNativeToolStatus(tool) ?? tool.status)}`}
      {item.incomplete ? ' · 原生尚未给出条目完成' : ''}</summary>
    {item.truncated ? <p role="status">此处显示保留的末尾片段，完整原件以原生记录为准。</p> : null}
    {text ? <Markdown text={text} /> : null}
    {item.kind === 'reasoning' ? (item.data as EventData['reasoning']).nativeContent?.map(part => <div key={part.index}>
      <p>原生正文 · 分段 {part.index}</p><Markdown text={part.text} />
    </div>) : null}
    {item.kind === 'plan' ? <ul>{(item.data as EventData['plan']).items.map((step, index) => <li key={index}>{step.text} · {step.status}</li>)}</ul> : null}
    {item.kind === 'file.read' ? <p>路径：{(item.data as EventData['file.read']).path}</p> : null}
    {item.kind === 'file.change' ? <ul>{(item.data as EventData['file.change']).changes.map((change, index) => <li key={index}>
      {change.path}<pre className="output">{change.diff ?? '原生未提供文本 diff'}</pre>
    </li>)}</ul> : null}
    {tool === undefined ? null : <details><summary>原生工具参数与返回</summary><pre className="output">{JSON.stringify({ input: tool.input, output: tool.output }, null, 2)}</pre></details>}
    <p>原生轮次：<code>{item.nativeTurnId}</code> · 条目：<code>{item.itemId}</code></p>
  </details>;
}

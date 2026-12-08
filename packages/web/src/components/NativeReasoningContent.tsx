import { nativeReasoningContent } from '@webdcc/protocol';

export function NativeReasoningContent({ item }: { item: { kind: string; itemKey?: string; data?: unknown; native?: unknown } }) {
  const parts = nativeReasoningContent(item);
  if (parts.length === 0) return null;
  const data = item.data as { incomplete?: boolean; truncated?: boolean } | undefined;
  return <details data-testid="native-reasoning-content" data-native-item-key={item.itemKey}>
    <summary>原生思考正文</summary>
    {data?.truncated ? <p>思考正文缓冲达到上限，保留的分段可能只有末尾内容。</p> : null}
    {data?.incomplete ? <p>原生正文未取得完整终稿</p> : null}
    {parts.map(part => <pre className="output" key={part.index} data-testid="native-reasoning-part" data-native-item-key={item.itemKey} data-native-index={part.index} data-raw-text={part.text}>{part.text}</pre>)}
  </details>;
}

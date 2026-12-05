import { useEffect, useRef, useState } from 'react';
import type { SessionUsageResponse } from '@webdcc/protocol';
import { api } from '../lib/api.js';

interface Props {
  sessionId: string;
  usageSeq: number;
  resetSeq: number;
  online: boolean;
  reconnectedAt: number;
  routeKey: string;
}
interface Reading {
  usage: SessionUsageResponse;
  reconnectedAt: number;
  routeKey: string;
}
const tokensFormat = new Intl.NumberFormat('zh-CN');

export function SessionTokenCount({ sessionId, usageSeq, resetSeq, online, reconnectedAt, routeKey }: Props): React.ReactElement | null {
  const lastReading = useRef<Reading>(undefined);
  const [reading, setReading] = useState<Reading>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!online) return;
    const last = lastReading.current;
    if (last?.routeKey === routeKey && last.reconnectedAt === reconnectedAt && last.usage.resetSeq === resetSeq && last.usage.throughSeq >= usageSeq) return;
    const controller = new AbortController();
    // Coalesce adjacent turn markers and usage frames from the live stream.
    const timer = window.setTimeout(() => {
      setFailed(false);
      void api.sessionUsage(sessionId, controller.signal).then(usage => {
        if (controller.signal.aborted) return;
        const next = { usage, reconnectedAt, routeKey };
        lastReading.current = next;
        setReading(next);
      }, () => {
        if (!controller.signal.aborted) setFailed(true);
      });
    }, 100);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [sessionId, usageSeq, resetSeq, online, reconnectedAt, routeKey, retry]);

  const usage = reading?.usage.resetSeq === resetSeq ? reading.usage : undefined;
  const stale = !online || reading?.reconnectedAt !== reconnectedAt || usage === undefined || usage.throughSeq < usageSeq;
  const context = reading?.routeKey === routeKey ? usage?.context : undefined;
  const capacity = context?.capacityTokens;
  const used = context?.usedTokens;
  const percent = used !== undefined && capacity !== undefined ? used / capacity * 100 : undefined;
  const contextText = used !== undefined ? `${tokensFormat.format(used)} / ${capacity === undefined ? '未知容量' : `${tokensFormat.format(capacity)} tok`}`
    : `${context?.state === 'awaiting-usage' ? '等待原生统计' : '用量未知'}${capacity === undefined ? ' · 容量未知' : ` / ${tokensFormat.format(capacity)} tok`}`;
  return <>
    <span className="session-context-usage" data-testid="session-context-usage"
      title={`最近一次原生请求的输入与输出 token（含缓存）；压缩后的实际占用等待新的原生统计。${context?.model === undefined ? '' : `模型：${context.model}。`}`}>
      上下文 {contextText}{percent === undefined ? '' : ` · ${tokensFormat.format(Math.round(percent * 10) / 10)}%`}
      {percent === undefined ? null : <progress className="session-context-meter" aria-label="上下文窗口使用率" max={100} value={Math.min(100, percent)} />}
      {stale && context !== undefined ? '（截至上次同步）' : ''}
    </span>
    {usage?.totalTokens !== undefined ? <span data-testid="session-token-count">
      {stale || usage.partial ? '已观测' : '累计'} {tokensFormat.format(usage.totalTokens)} tok
      {stale ? '（截至上次同步）' : usage.partial ? '（部分用量）' : ''}
    </span> : usage?.partial ? <span data-testid="session-token-count">用量未完整记录</span> : null}
    {failed && online ? <button type="button" onClick={() => setRetry(value => value + 1)}>重试读取用量</button> : null}
  </>;
}

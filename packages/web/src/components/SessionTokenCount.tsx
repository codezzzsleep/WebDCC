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
  sessionId: string;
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
    if (last?.sessionId === sessionId && last.routeKey === routeKey && last.reconnectedAt === reconnectedAt && last.usage.resetSeq === resetSeq && last.usage.throughSeq >= usageSeq) return;
    const controller = new AbortController();
    // Coalesce adjacent turn markers and usage frames from the live stream.
    const timer = window.setTimeout(() => {
      setFailed(false);
      void api.sessionUsage(sessionId, controller.signal).then(usage => {
        if (controller.signal.aborted) return;
        const next = { sessionId, usage, reconnectedAt, routeKey };
        lastReading.current = next;
        setReading(next);
      }, () => {
        if (!controller.signal.aborted) setFailed(true);
      });
    }, 100);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [sessionId, usageSeq, resetSeq, online, reconnectedAt, routeKey, retry]);

  const currentReading = reading?.sessionId === sessionId ? reading : undefined;
  const usage = currentReading?.usage.resetSeq === resetSeq ? currentReading.usage : undefined;
  const stale = !online || currentReading?.reconnectedAt !== reconnectedAt || usage === undefined || usage.throughSeq < usageSeq;
  const context = currentReading?.routeKey === routeKey ? usage?.context : undefined;
  const budget = context?.budget;
  const capacity = budget?.modelWindowTokens ?? context?.capacityTokens;
  const budgetOnly = context?.capacityKind === 'usable-budget' && budget === undefined;
  const used = context?.usedTokens;
  const percent = used !== undefined && capacity !== undefined ? used / capacity * 100 : undefined;
  const missingCapacity = context?.capacityStatus === 'awaiting-result' ? '等待回合统计'
    : context?.capacityStatus === 'not-reported' ? '原生未提供容量'
      : context?.capacityStatus === 'model-unmatched' ? '尚未确认当前模型容量'
        : context?.capacityStatus === 'ambiguous-model' ? '原生容量记录存在歧义' : '容量未知';
  const contextText = used !== undefined ? capacity === undefined ? `${tokensFormat.format(used)} tok · ${missingCapacity}` : `${tokensFormat.format(used)} / ${tokensFormat.format(capacity)} tok`
    : `${context?.state === 'awaiting-usage' ? '等待原生统计' : '用量未知'}${capacity === undefined ? ` · ${missingCapacity}` : ` / ${tokensFormat.format(capacity)} tok`}`;
  return <>
    <span className="session-context-usage" data-testid="session-context-usage"
      title={`最近一次原生请求的输入与输出 token（含缓存）；百分比按${budgetOnly ? '原生可用预算' : '模型窗口'}计算。压缩后的实际占用等待新的原生统计。${context?.model === undefined ? '' : `模型：${context.model}。`}`}>
      {budgetOnly ? '可用上下文' : '上下文'} {contextText}{percent === undefined ? '' : ` · ${tokensFormat.format(Math.round(percent * 10) / 10)}%`}
      {percent === undefined ? null : <progress className="session-context-meter" aria-label={budgetOnly ? '原生上下文预算使用率' : '上下文窗口使用率'} max={100} value={Math.min(100, percent)} />}
      {stale && context !== undefined ? '（截至上次同步）' : ''}
    </span>
    <details className="session-context-details" data-testid="session-context-details">
      <summary>上下文详情</summary>
      <div role="note">
        {capacity === undefined ? <p>{missingCapacity}。仅在当前模型的容量得到确认后显示占比。</p> : null}
        <p>模型总窗口：{budget?.modelWindowTokens !== undefined ? `${tokensFormat.format(budget.modelWindowTokens)} tok` : context?.capacityKind === 'model-window' && capacity !== undefined ? `${tokensFormat.format(capacity)} tok` : '当前原生统计未提供'}</p>
        {context?.capacityKind === 'usable-budget' ? <p>原生可用预算：{context.capacityTokens === undefined ? '原生未提供' : `${tokensFormat.format(context.capacityTokens)} tok`}，已预留部分空间。</p> : null}
        <p>自动压缩阈值：{budget?.autoCompactTokens === undefined ? '当前原生统计未提供' : `${tokensFormat.format(budget.autoCompactTokens)} tok${budget.compactionConfigured ? '（配置值）' : '（原生默认）'}`}</p>
        {budget?.autoCompactScope === 'body_after_prefix' ? <p>压缩阈值只计算初始前缀之后新增的内容，不能用上方完整用量计算压缩进度。</p> : null}
        {budget === undefined ? null : <p>窗口来源：{budget.windowConfigured ? '当前原生配置' : '当前版本原生模型目录'}（Codex {budget.nativeVersion}）。目录预算已与实际原生上报值核对。</p>}
        <p>用量截至最近一次原生请求；尚未发送的草稿和正在生成的内容可能尚未计入。</p>
      </div>
    </details>
    {usage?.totalTokens !== undefined ? <span data-testid="session-token-count">
      {stale || usage.partial ? '已观测' : '累计'} {tokensFormat.format(usage.totalTokens)} tok
      {stale ? '（截至上次同步）' : usage.partial ? '（部分用量）' : ''}
    </span> : usage?.partial ? <span data-testid="session-token-count">用量未完整记录</span> : null}
    {failed && online ? <button type="button" onClick={() => setRetry(value => value + 1)}>重试读取用量</button> : null}
  </>;
}

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const number = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
function resetTime(value: unknown): string {
  if (!number(value)) return '未提供';
  const time = new Date(value * 1000);
  return Number.isFinite(time.getTime()) ? time.toLocaleString() : '未提供';
}
function Window({ title, value }: { title: string; value: unknown }): React.ReactElement {
  const window = object(value);
  return <div>
    <strong>{title}</strong>
    <p>{number(window['usedPercent']) ? `原生报告已使用 ${window['usedPercent']}%` : '使用比例未提供'}
      {number(window['windowDurationMins']) ? ` · 窗口 ${window['windowDurationMins']} 分钟` : ''}</p>
    <p>重置时间：{resetTime(window['resetsAt'])}</p>
  </div>;
}

/** Presents an explicit account/rateLimits/read snapshot, without deriving permission. */
export function CodexRateLimits({ discovery }: { discovery: unknown }): React.ReactElement {
  const catalog = object(discovery);
  if (catalog['available'] !== true) return <details data-testid="codex-rate-limits"><summary>原生账号限额</summary>
    <p role="status">当前限额未确认。{typeof catalog['reason'] === 'string' ? catalog['reason'] : '请刷新原生状态后读取。'}</p>
  </details>;
  const result = object(catalog['value']);
  const multi = object(result['rateLimitsByLimitId']);
  const entries = Object.keys(multi).length ? Object.entries(multi)
    : result['rateLimits'] !== null && typeof result['rateLimits'] === 'object' ? [['default', result['rateLimits']]] : [];
  return <details data-testid="codex-rate-limits">
    <summary>原生账号限额</summary>
    <p>来自最近一次原生读取。账号限额与本会话 token 用量分别统计；刷新原生状态可重新读取。</p>
    <p role="status">{result['ordinaryUsageAllowed'] === true ? '原生确认普通包含用量可用。'
      : result['ordinaryUsageAllowed'] === false ? '原生报告普通包含用量不可用。' : '普通包含用量是否可用尚未确认。'}</p>
    {entries.length === 0 ? <p>本次读取未提供限额窗口。</p> : entries.map(([id, value]) => {
      const bucket = object(value); const credits = object(bucket['credits']); const spending = object(bucket['individualLimit']);
      return <section key={String(id)}>
        <h4>{typeof bucket['limitName'] === 'string' ? bucket['limitName'] : String(id)}</h4>
        {typeof bucket['planType'] === 'string' ? <p>原生计划类型：{bucket['planType']}</p> : null}
        {typeof bucket['normalModelSlug'] === 'string' ? <p>对应模型：{bucket['normalModelSlug']}</p> : null}
        <Window title="主要窗口" value={bucket['primary']} />
        <Window title="次要窗口" value={bucket['secondary']} />
        <p>额度：{credits['unlimited'] === true ? '原生报告不限额' : credits['hasCredits'] === false ? '原生报告无额度'
          : typeof credits['balance'] === 'string' ? credits['balance'] : credits['hasCredits'] === true ? '原生报告有额度，余额未提供' : '未提供'}</p>
        <p>支出控制：{bucket['spendControlReached'] === true ? '已达到限制' : bucket['spendControlReached'] === false ? '未达到限制' : '未确认'}</p>
        {typeof spending['limit'] === 'string' ? <p>原生支出限额：{spending['limit']} · 已使用：{typeof spending['used'] === 'string' ? spending['used'] : '未提供'}
          {number(spending['remainingPercent']) ? ` · 剩余 ${spending['remainingPercent']}%` : ''} · 重置：{resetTime(spending['resetsAt'])}</p> : null}
      </section>;
    })}
    <p>重置时间和百分比不代表账号已恢复权限；此页面不会据此自动重试请求。</p>
  </details>;
}

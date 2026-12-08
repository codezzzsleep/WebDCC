const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const windows: Record<string, string> = { five_hour: '5 小时窗口', seven_day: '7 天窗口', seven_day_opus: 'Opus 7 天窗口', seven_day_sonnet: 'Sonnet 7 天窗口', seven_day_overage_included: '额外包含用量 7 天窗口', overage: '额外用量' };
const statuses: Record<string, string> = { allowed: '原生报告可用', allowed_warning: '原生报告可用，接近限制', rejected: '原生报告受限' };
const reasons: Record<string, string> = { overage_not_provisioned: '未开通额外用量', org_level_disabled: '组织已禁用', org_level_disabled_until: '组织暂时禁用', out_of_credits: '额度不足', seat_tier_level_disabled: '席位等级禁用', member_level_disabled: '成员已禁用', seat_tier_zero_credit_limit: '席位额度为零', group_zero_credit_limit: '组额度为零', member_zero_credit_limit: '成员额度为零', org_service_level_disabled: '组织服务禁用', no_limits_configured: '没有配置限制', fetch_error: '原生读取失败', unknown: '原生原因未知' };
function time(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '未提供';
  // The pinned SDK declaration does not specify the timestamp unit.
  // Preserve the native value until an exact native unit is documented.
  return String(value);
}
function state(value: unknown): string { return typeof value === 'string' ? statuses[value] ?? value : '未确认'; }
function flag(value: unknown): string { return value === true ? '是' : value === false ? '否' : '未提供'; }

/** SDK rate_limit_event is an observation, not a fresh account query or retry policy. */
export function ClaudeRateLimits({ value }: { value: unknown }): React.ReactElement {
  const event = object(value); const info = object(event['rate_limit_info']);
  return <details><summary>Claude 原生限额观察</summary>
    {event['type'] !== 'rate_limit_event' ? <p>当前连接尚未收到原生限额事件；不能按无限额解释。</p> : <>
      <p role="status">{state(info['status'])}</p>
      <p>窗口：{typeof info['rateLimitType'] === 'string' ? windows[info['rateLimitType']] ?? info['rateLimitType'] : '原生未提供'} · 重置时间（原生值）：{time(info['resetsAt'])}</p>
      {typeof info['utilization'] === 'number' && Number.isFinite(info['utilization']) ? <p>原生 utilization：{info['utilization']}</p> : null}
      <p>额外用量状态：{state(info['overageStatus'])} · 重置时间（原生值）：{time(info['overageResetsAt'])}</p>
      <p>额外用量启用：{flag(info['overageEnabled'])} · 原生 isUsingOverage：{flag(info['isUsingOverage'])} · 原生 overageInUse：{flag(info['overageInUse'])}</p>
      {typeof info['overageDisabledReason'] === 'string' ? <p>原生限制原因：{reasons[info['overageDisabledReason']] ?? info['overageDisabledReason']}</p> : null}
      {typeof info['limitScope'] === 'string' ? <p>限制范围：{info['limitScope'] === 'group_pool' ? '组共享预算' : info['limitScope'] === 'service' ? '服务' : info['limitScope'] === 'channel' ? '通道' : info['limitScope']}</p> : null}
      {typeof info['errorCode'] === 'string' ? <p>原生错误码：{info['errorCode']}</p> : null}
    </>}
    <p>这是当前连接最近收到的原生事件。重新读取控制页不会主动刷新账号限额；重置时间不代表已恢复权限，也不会触发自动重试。</p>
  </details>;
}

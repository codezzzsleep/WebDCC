/** Some ACP versions send a provider failure as the entire assistant message,
 * followed by stopReason=end_turn. Require the complete executor envelope. */
export function antigravityExecutorError(text: unknown): { status: number; title: string; hint: string; traceId?: string } | undefined {
  if (typeof text !== 'string' || !text.trimStart().startsWith('⚠')) return;
  const match = /^\s*⚠\uFE0F?\s*agent executor error: generating and executing: Error ([45]\d\d), Message: ([\s\S]*), Status: \1 [^,\r\n]+, Details: \[[\s\S]*\]\s*$/.exec(text);
  if (!match) return;
  const status = Number(match[1]); const body = match[2]!;
  if (status === 405 && /^\s*<!doctype\s*html/i.test(body) && /errors\.aliyun\.com|block_traceid_tips/i.test(body)) {
    const traceId = /"traceid"\s*:\s*"([a-zA-Z0-9_-]{8,96})"/.exec(body)?.[1];
    return { status, title: '上游网关拦截了请求（HTTP 405）', hint: '请联系模型服务商核对拦截原因。之前的工具操作可能已执行，消息未自动重发。', ...(traceId ? { traceId } : {}) };
  }
  if (status === 429) {
    const rate = /RPS limit exceeded, limit=(\d{1,8})\b/.exec(body)?.[1];
    return { status, title: rate ? '上游请求已超过每秒 ' + rate + ' 次的限制（HTTP 429）' : '上游请求受到限制（HTTP 429）',
      hint: '请稍后再试，并检查服务商的请求额度。消息未自动重发。' };
  }
  return { status, title: '模型服务请求失败（HTTP ' + status + '）', hint: '请核对模型服务和接口配置。消息未自动重发。' };
}

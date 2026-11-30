import type { EventData, StoredEvent } from './events.js';

type Presentation = { kind: 'internal'; data: EventData['internal'] } | { kind: 'notice'; data: EventData['notice'] };
const record = (value: unknown): Record<string, unknown> | undefined => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const count = (value: unknown): boolean => typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** Verified Claude SDK housekeeping is retained as evidence, not individual
 * process steps. Estimates are never promoted to billed token usage. Unknown
 * shapes and failures stay visible; this also handles previously saved rows. */
export function claudeOperationalEvent(value: unknown): Presentation | undefined {
  const frame = record(value);
  if (!frame || !text(frame['session_id']) || !text(frame['uuid'])) return;
  if (frame['error'] !== undefined || frame['is_error'] === true) return;
  const type = frame['type'], subtype = frame['subtype'];
  const nativeType = type === 'system' ? `system/${String(subtype)}` : String(type);
  const internal: Presentation = { kind: 'internal', data: { nativeType } };
  if (type === 'system' && subtype === 'informational') {
    const level = frame['level'];
    if (!text(frame['content']) || !['info', 'notice', 'suggestion', 'warning'].some(value => value === level)) return;
    return { kind: 'notice', data: { level: level === 'warning' ? 'warning' : 'info', nativeType, text: frame['content'] } };
  }
  if (type === 'system' && subtype === 'thinking_tokens') {
    if (count(frame['estimated_tokens']) && count(frame['estimated_tokens_delta'])) return internal;
    return;
  }
  if (type === 'command_lifecycle' && text(frame['command_uuid'])) {
    if (['queued', 'started', 'completed'].includes(String(frame['state']))) return internal;
    if (frame['state'] === 'cancelled') return { kind: 'notice', data: { level: 'info', nativeType, text: 'Claude 消息已取消' } };
    return;
  }
  if (type === 'tool_progress' && frame['heartbeat'] === true && text(frame['tool_use_id']) && text(frame['tool_name'])
    && (frame['parent_tool_use_id'] === null || text(frame['parent_tool_use_id'])) && count(frame['elapsed_time_seconds'])
    && frame['subagent_retry'] === undefined) return internal;
  if (type !== 'system' || !['hook_started', 'hook_progress', 'hook_response'].includes(String(subtype))
    || !text(frame['hook_id']) || !text(frame['hook_name']) || !text(frame['hook_event'])) return;
  if (subtype === 'hook_started') return internal;
  if (!['stdout', 'stderr', 'output'].every(key => typeof frame[key] === 'string')) return;
  if (subtype === 'hook_response' && !['success', 'error', 'cancelled'].includes(String(frame['outcome']))) return;
  if (frame['exit_code'] !== undefined && (typeof frame['exit_code'] !== 'number' || !Number.isInteger(frame['exit_code']))) return;
  if (frame['outcome'] === 'error' || frame['outcome'] === 'cancelled' || frame['exit_code'] !== undefined && frame['exit_code'] !== 0 || frame['stderr'] !== '') {
    return { kind: 'notice', data: { level: 'warning', nativeType,
      text: `Claude 钩子${frame['outcome'] === 'cancelled' ? '已取消' : frame['outcome'] === 'error' || frame['exit_code'] !== undefined && frame['exit_code'] !== 0 ? '执行失败' : '有诊断输出'}：${frame['hook_name']}`,
      details: String(frame['stderr'] || frame['output'] || '') } };
  }
  // A hook can exit successfully while returning a blocking decision. Only
  // known context-only JSON output is housekeeping; preserve other feedback.
  const output = String(frame['output'] || frame['stdout'] || '');
  if (output.trim()) {
    let contextOnly = false;
    try {
      const body = record(JSON.parse(output));
      const specific = record(body?.['hookSpecificOutput']);
      contextOnly = body !== undefined && Object.keys(body).every(key => key === 'hookSpecificOutput')
        && specific !== undefined && Object.keys(specific).every(key => ['hookEventName', 'additionalContext'].includes(key))
        && typeof specific['additionalContext'] === 'string';
    } catch { /* Non-JSON hook feedback is visible too. */ }
    if (!contextOnly) return { kind: 'notice', data: { level: 'info', nativeType, text: `Claude 钩子输出：${frame['hook_name']}`, details: output } };
  }
  return internal;
}

/** Projection only: preserve the original stored row and native identity. */
export function presentClaudeOperationalEvent(event: StoredEvent): StoredEvent {
  if (event.kind !== 'unknown') return event;
  const presentation = claudeOperationalEvent(event.native);
  if (!presentation || presentation.data.nativeType !== (event.data as EventData['unknown']).nativeType) return event;
  return { ...event, ...presentation };
}

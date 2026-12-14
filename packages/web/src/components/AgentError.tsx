import { Icon } from './Icon.js';
import { antigravityExecutorError } from '@webdcc/protocol';
import { EncryptedHistoryRecovery } from './EncryptedHistoryRecovery.js';

/** Display only: the stored error remains the original native text. */
export function AgentError({ message, sessionId }: { message: string; sessionId?: string }): React.ReactElement {
  const executor = antigravityExecutorError(message);
  if (executor) return <div className="error-card" data-testid="executor-error" role="alert">
    <Icon name="alert" size={15} />
    <div className="error-card-body">
      <strong>{executor.title}</strong>
      <p>{executor.hint}</p>
      {executor.traceId ? <p>请求 ID <code style={{ overflowWrap: 'anywhere' }}>{executor.traceId}</code></p> : null}
      <details><summary>查看原始错误</summary><pre className="output" tabIndex={0}>{message}</pre></details>
    </div>
  </div>;
  let fields: Record<string, unknown> | undefined;
  try {
    const parsed: unknown = JSON.parse(message);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) fields = parsed as Record<string, unknown>;
  } catch { /* Ordinary error text is already readable. */ }
  let title = fields === undefined ? message : typeof fields['message'] === 'string' ? fields['message'] : 'Agent 返回错误';
  const encryptedHistory = /\binvalid_encrypted_content\b|encrypted content[^\n]*?(?:could not|cannot) be verified/iu.test(message);
  if (encryptedHistory) title = '当前接入无法验证历史推理密文';
  const reconnect = /^Reconnecting\.\.\.\s*(\d+\/\d+)$/.exec(title);
  if (reconnect && fields?.['codexErrorInfo'] !== undefined) title = `模型响应连接中断（原生曾尝试重连 ${reconnect[1]}）`;
  const detail = fields !== undefined && typeof fields['additionalDetails'] === 'string' ? fields['additionalDetails'] : undefined;
  return <div className="error-card" data-testid="error-card" role="alert">
    <Icon name="alert" size={15} />
    <div className="error-card-body">
      <span>{title}</span>
      {encryptedHistory ? <p>可从模型菜单切回原 Provider 及原凭据后继续。原始记录保留，消息不会自动重发。</p> : null}
      {encryptedHistory && sessionId ? <EncryptedHistoryRecovery sessionId={sessionId} /> : null}
      {detail ? <p>{detail}</p> : null}
      {fields === undefined && !encryptedHistory ? null : <details>
        <summary>查看原始错误</summary>
        <pre className="output" tabIndex={0}>{message}</pre>
      </details>}
    </div>
  </div>;
}

import { Link } from '@tanstack/react-router';
import type { HotRecovery } from '@webdcc/protocol';

function explanation(reason: string): string {
  if (reason.includes('record-limit')) return '本次核对已达到记录条数上限';
  if (reason.includes('size-limit')) return '本次核对已达到内容大小上限';
  if (reason.includes('witness-limit')) return '需要比对的历史记录过多';
  if (reason.includes('schema') || reason.includes('version-not-supported')) return '原生记录的格式与当前版本不兼容';
  if (reason.includes('sensitive') || reason.includes('payload-not-available')) return '原始内容不完整或已脱敏';
  if (reason.includes('read-failed')) return '读取记录失败，可刷新重试';
  if (reason.includes('conflict') || reason.includes('contradictory') || reason.includes('multiple-completed')) return '相关记录不一致';
  if (reason.includes('context-not-recorded')) return '缺少输出与对话轮次的关联记录';
  if (reason.includes('not-supported') || reason.includes('consumer-required')) return '暂不支持恢复此类记录';
  return '无法验证原生记录的完整性';
}

export function RecoveryNotice({ sessionId, hot, completed, terminal }: {
  sessionId: string; hot?: HotRecovery; completed?: HotRecovery; terminal?: HotRecovery;
}): React.ReactElement | null {
  const scopes = [
    { id: 'hot', label: '中断前的实时输出', recovery: hot },
    { id: 'completed', label: '已完成的输出', recovery: completed },
    { id: 'native-terminal', label: '轮次结果', recovery: terminal },
  ].flatMap(({ id, label, recovery }) => recovery?.coverage === 'partial' ? [{ id, label, recovery }] : []);
  if (!scopes.length) return null;
  const reasons = new Set(scopes.flatMap(({ recovery }) => recovery.issues.map(issue => explanation(issue.reason))));
  if (scopes.some(({ recovery }) => recovery.hasMore) && ![...reasons].some(reason => reason.includes('上限'))) reasons.add('本次核对已达到读取上限');
  return <div className="timeline-inner notice-card" role="status" data-testid="recovery-notice">
    <div>
      <strong>部分记录未能核实</strong> {[...reasons].join('。')}
      <details><summary>查看核对详情</summary>
        {scopes.map(({ id, label, recovery }) => <div key={id} data-testid={id + '-recovery-incomplete'}>
          <strong>{label}</strong>
          {recovery.issues.map(({ reason, envelopeId }, index) => <div key={index}>
            {explanation(reason)} {envelopeId === null ? null : <Link to="/settings/native-events" search={{ sessionId, envelopeId }}>原生记录 #{envelopeId}</Link>}
          </div>)}
          {recovery.omittedIssues > 0 ? <span>另有 {recovery.omittedIssues} 项未列出</span> : null}
        </div>)}
        <Link to="/settings/native-events" search={{ sessionId }}>查看本会话的原生记录</Link>
      </details>
    </div>
  </div>;
}

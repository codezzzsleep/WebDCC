import { useEffect, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { api } from '../lib/api.js';
import { store } from '../lib/store.js';

export function ContinueAfterLoss({ sessionId, turnId }: { sessionId: string; turnId: string }): React.ReactElement {
  const [revision, setRevision] = useState<string>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    void api.reconciliation(sessionId).then(({ capabilities }) => {
      if (!current) return;
      const preview = capabilities?.continuation;
      if (preview?.turnId === turnId) setRevision(preview.revision);
      else setError('暂时无法确认上一轮已停止，输入已保留。');
    }).catch(() => { if (current) setError('未能读取执行状态，输入已保留。'); });
    return () => { current = false; };
  }, [sessionId, turnId, attempt]);
  const resume = async (): Promise<void> => {
    if (busy || !revision) return;
    setBusy(true);
    try {
      await api.continueAfterLoss(sessionId, revision);
      await store.refreshQueue(sessionId);
      if (store.uncertainInput(sessionId)) { setRevision(undefined); setError('请重新核对会话状态。'); }
    } catch (failure) {
      setRevision(undefined); setError(failure instanceof Error ? failure.message : '请重新核对会话状态。');
      await store.refreshQueue(sessionId);
    } finally { setBusy(false); }
  };
  return <div className="notice-card" data-testid="continue-after-loss">
    <div><span role="status">{error || (revision ? '上轮进程已退出，结果未知。继续后可在原会话发送新消息，旧输入不会重发。' : '正在核对上轮执行状态…')}</span>
      <div className="row-actions">
        {revision ? <button type="button" className="btn" disabled={busy} onClick={() => void resume()}>{busy ? '正在恢复…' : '继续此会话'}</button> : null}
        {error ? <button type="button" className="btn" disabled={busy} onClick={() => { setError(''); setAttempt(n => n + 1); void store.refreshQueue(sessionId); }}>重新检查</button> : null}
        <Link className="btn" to="/settings/native-events" search={{ sessionId }}>核对原生执行</Link>
      </div>
    </div>
  </div>;
}

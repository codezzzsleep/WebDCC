import { useRef, useState } from 'react';
import { store } from '../lib/store.js';

export function QueuedMessageRecall({ sessionId, commandId }: { sessionId: string; commandId: string }): React.ReactElement {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const identity = useRef({ sessionId, commandId });
  identity.current = { sessionId, commandId };
  const isCurrent = (): boolean => identity.current.sessionId === sessionId && identity.current.commandId === commandId;
  return <>
    <button type="button" className="btn" disabled={busy || !store.canRecallQueuedInput(sessionId, commandId)} onClick={() => {
      if (running.current) return;
      running.current = true; setBusy(true);
      setError('');
      void store.recallQueuedToComposer(sessionId, commandId).catch(cause => {
        if (isCurrent()) setError(cause instanceof Error ? cause.message : String(cause));
      }).finally(() => {
        running.current = false;
        setBusy(false);
      });
    }}>修改消息</button>
    {error ? <span className="status-failed" role="alert">{error}</span> : null}
  </>;
}

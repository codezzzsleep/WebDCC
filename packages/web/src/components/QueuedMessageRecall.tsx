import { useState } from 'react';
import { store } from '../lib/store.js';

export function QueuedMessageRecall({ sessionId, commandId }: { sessionId: string; commandId: string }): React.ReactElement {
  const [error, setError] = useState('');
  return <>
    <button type="button" className="btn" disabled={!store.canRecallQueuedInput(sessionId, commandId)} onClick={() => {
      setError('');
      void store.recallQueuedToComposer(sessionId, commandId).catch(cause => setError(cause instanceof Error ? cause.message : String(cause)));
    }}>修改消息</button>
    {error ? <span className="status-failed" role="alert">{error}</span> : null}
  </>;
}

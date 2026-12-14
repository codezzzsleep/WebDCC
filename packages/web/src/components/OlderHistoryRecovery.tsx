import { useStoreVersion } from '../lib/hooks.js';
import { store } from '../lib/store.js';

export function OlderHistoryRecovery({ sessionId, retry }: { sessionId: string; retry: () => void }): React.ReactElement | null {
  useStoreVersion();
  const state = store.getOlderHistoryState(sessionId);
  if (state.phase === 'loading') return <div className="timeline-inner muted" role="status">正在加载更早的记录…</div>;
  if (state.phase !== 'error') return null;
  return <div className="timeline-inner notice-card" role="alert" data-testid="older-history-recovery">
    <span>{state.error}</span>{' '}
    <button type="button" className="btn" onClick={retry}>重新加载历史</button>
  </div>;
}

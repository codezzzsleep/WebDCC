import { expect, it } from 'vitest';
import { openDb } from '../src/db.js';
import { Store } from '../src/store.js';
import { SessionManager } from '../src/manager.js';
import { interruptedAntigravity } from './fixtures/antigravity-loss.js';

it('keeps the admission uncertain across explicit continuation and repeated restart, without creating a native outcome', async () => {
  const db = openDb(':memory:'); const store = new Store(db);
  try {
    const { id } = await interruptedAntigravity(store, '/tmp', '/tmp/profile');
    const manager = new SessionManager(store, { idleDisposeMin: 0 });
    for (const delivery of ['send', 'queue', 'steer'] as const) await expect(manager.prepareInput(id, { text: 'next', delivery })).rejects.toThrow('本次消息未发送');
    const preview = store.reconciliations.continuation(id, '/tmp/profile')!;
    expect(store.reconciliations.continuation(id, '/tmp/wrong-profile')).toBeUndefined();
    expect(() => store.reconciliations.continueAfterLoss(id, '/tmp/profile', 'stale')).toThrow('已变化');
    const apply = () => store.reconciliations.continueAfterLoss(id, '/tmp/profile', preview.revision);
    apply(); expect(apply).toThrow('已变化');
    const restarted = new SessionManager(store, { idleDisposeMin: 0 });
    expect(store.journal.get('old-input')?.state).toBe('uncertain');
    expect(store.journal.queue(id)).toEqual([]);
    expect(store.eventsOfKinds(id, ['turn.completed'])).toEqual([]);
    expect(store.getSession(id)).toMatchObject({ status: 'idle', nativeId: 'original-native' });
    await expect(restarted.prepareInput(id, { text: 'different prompt', delivery: 'send' })).resolves.toMatchObject({ text: 'different prompt' });
    await manager.disposeAll(); await restarted.disposeAll();
  } finally { db.close(); }
});

it('rejects live writers and stale previews after another input appears', async () => {
  const db = openDb(':memory:'); const store = new Store(db);
  const { id, child, exit } = await interruptedAntigravity(store, '/tmp', '/tmp/profile', true);
  try {
    expect(store.reconciliations.continuation(id, '/tmp/profile')).toBeUndefined();
    child.kill(); await exit;
    const preview = store.reconciliations.continuation(id, '/tmp/profile')!;
    store.journal.enqueue('other-input', id, 'other-turn', { text: 'queued text' });
    expect(() => store.reconciliations.continueAfterLoss(id, '/tmp/profile', preview.revision)).toThrow('已变化');
    expect(store.journal.queue(id).map(row => row.state)).toEqual(['uncertain', 'queued']);
  } finally { child.kill(); db.close(); }
});

it.each(['request', 'owner', 'interaction', 'completed', 'command', 'process'] as const)('fails closed on a changed %s', async kind => {
  const db = openDb(':memory:'); const store = new Store(db);
  try {
    const { id } = await interruptedAntigravity(store, '/tmp', '/tmp/profile');
    if (kind === 'request') db.exec("UPDATE native_owners SET active_native_turn_id = 'another-prompt'");
    if (kind === 'owner') db.exec("UPDATE native_owners SET state = 'active'");
    if (kind === 'process') db.exec('UPDATE native_owners SET managed_process = NULL');
    if (kind === 'interaction') store.appendEvent({ sessionId: id, turnId: 'old-turn', kind: 'question', itemKey: 'q', data: { questionId: 'q', prompt: 'pending', status: 'pending' } });
    if (kind === 'completed') store.appendEvent({ sessionId: id, turnId: 'old-turn', kind: 'turn.completed', itemKey: 'end', data: { status: 'completed', durationMs: 1 } });
    if (kind === 'command') store.journal.state('old-input', 'completed');
    expect(store.reconciliations.continuation(id, '/tmp/profile')).toBeUndefined();
    expect(store.journal.queue(id)).toHaveLength(1);
  } finally { db.close(); }
});

import { once } from 'node:events';
import { spawn } from 'node:child_process';
import type { Store } from '../../src/store.js';

/** A disconnected prompt with a real, identifiable former local process. */
export async function interruptedAntigravity(store: Store, cwd: string, profile: string, running = false) {
  const workspace = store.createWorkspace('ACP interruption', cwd);
  const { id } = store.createSession({ workspaceId: workspace.id, agent: 'antigravity' });
  store.updateSession(id, { nativeId: 'original-native', status: 'error' });
  const identity = store.nativeOwners.acquire('former', id, 'antigravity', 'original-native');
  store.nativeOwners.activate(id, identity, 'original-native');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const exit = once(child, 'exit');
  store.nativeOwners.bindProcess(id, identity, child.pid!, profile, '1.5.30');
  if (!running) { child.kill(); await exit; }
  store.journal.claim({ op: 'send', sessionId: id, clientCommandId: 'old-input', text: 'previous prompt', intent: 'send' });
  store.journal.enqueue('old-input', id, 'old-turn', { text: 'previous prompt', delivery: 'send' });
  store.journal.beginInput('old-turn');
  const requestId = store.journal.nativeRequestId('old-turn');
  store.nativeHistory.bind(id, requestId, 'old-turn');
  store.nativeOwners.observe(id, identity, requestId);
  store.nativeOwners.release(id, identity, true);
  store.journal.inputState('old-turn', 'uncertain');
  const base = { sessionId: id, turnId: 'old-turn' };
  store.appendEvent({ ...base, kind: 'user.message', itemKey: 'old-message', data: { text: 'previous prompt', clientCommandId: 'old-input' } });
  store.appendEvent({ ...base, kind: 'turn.started', itemKey: 'start', data: {} });
  store.appendEvent({ ...base, kind: 'notice', itemKey: 'turn-uncertain-old-turn', data: { level: 'warning', nativeType: 'command-uncertain', text: '结果待核对' } });
  return { id, child, exit };
}

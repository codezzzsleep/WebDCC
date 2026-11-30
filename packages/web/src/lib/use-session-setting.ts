import { useRef, useState } from 'react';
import type { Command } from '@webdcc/protocol';
import { api } from './api.js';
import { store } from './store.js';
import { randomUuid } from './uuid.js';

type Setting = { op: 'set-model'; model: string } | { op: 'set-reasoning-effort'; reasoningEffort: string } | { op: 'set-access-mode'; accessMode: string };

/** All three Agents wait for the same server command boundary. The page keeps
 * its accepted value until completion, including after rejection or navigation. */
export function useSessionSetting(sessionId: string | null) {
  const owner = useRef({ sessionId });
  if (owner.current.sessionId !== sessionId) owner.current = { sessionId };
  const pending = useRef<object | undefined>(undefined);
  const [status, setStatus] = useState<{ owner: object; label: string; error?: string; busy: boolean }>();
  const current = status?.owner === owner.current ? status : undefined;
  const run = async (label: string, action: () => Promise<void>): Promise<boolean> => {
    const scope = owner.current;
    if (sessionId === null || pending.current === scope) return false;
    pending.current = scope; setStatus({ owner: scope, label, busy: true });
    try {
      await action();
      if (owner.current !== scope) return false;
      await store.ensureSession(sessionId);
      if (owner.current !== scope) return false;
      setStatus(undefined); return true;
    } catch (cause) {
      if (owner.current === scope) setStatus({ owner: scope, label, busy: false, error: cause instanceof Error ? cause.message : String(cause) });
      return false;
    } finally { if (pending.current === scope) pending.current = undefined; }
  };
  const change = (label: string, setting: Setting): Promise<boolean> => run(label, async () => {
    const command = { ...setting, sessionId: sessionId!, clientCommandId: randomUuid() } as Command;
    const result = await api.command(command);
    if (!result.ok) throw new Error(result.error ?? '设置未保存，请重新选择');
  });
  return { change, run, busy: current?.busy === true, label: current?.label, error: current?.error };
}

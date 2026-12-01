export interface SubagentTarget { sessionId: string; agent: 'codex' | 'claude-code'; key?: string }
export interface SubagentSelection { key: string; revision: number }
const eventName = 'wdcc:subagent-open';

/** Read-only navigation; native identities are resolved by each Harness panel. */
export function openSubagent(target: SubagentTarget): void {
  window.dispatchEvent(new CustomEvent(eventName, { detail: target }));
}

export function onSubagentOpen(read: (target: SubagentTarget) => void): () => void {
  const listener = (event: Event): void => {
    const value = (event as CustomEvent<Partial<SubagentTarget> | undefined>).detail;
    if (!value || typeof value.sessionId !== 'string' || !['codex', 'claude-code'].includes(value.agent ?? '')
      || value.key !== undefined && typeof value.key !== 'string') return;
    read(value as SubagentTarget);
  };
  window.addEventListener(eventName, listener);
  return () => window.removeEventListener(eventName, listener);
}

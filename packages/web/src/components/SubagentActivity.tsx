import { claudeTaskStatusLabel, codexSubagentStatusLabel } from '@webdcc/protocol';
import { openSubagent } from '../lib/subagent-navigation.js';
import type { SubagentActivityEntry } from '../lib/subagent-activity.js';

export function SubagentActivity({ sessionId, entries }: { sessionId: string; entries: readonly SubagentActivityEntry[] }): React.ReactElement | null {
  if (!entries.length) return null;
  return <div className="subagent-activity" data-testid="subagent-activity" aria-label="本轮子任务">
    {entries.map(entry => <button type="button" key={entry.key} className="subagent-activity-chip" onClick={() => openSubagent({ sessionId, agent: entry.agent, key: entry.key })}
      title={entry.agent === 'codex' ? codexSubagentStatusLabel(entry.status) : claudeTaskStatusLabel(entry.status)}>
      <span className={`subagent-status-dot ${entry.status}`} aria-hidden="true" /><span>{entry.name}</span><span className="visually-hidden">{entry.agent === 'codex' ? codexSubagentStatusLabel(entry.status) : claudeTaskStatusLabel(entry.status)}</span>
    </button>)}
  </div>;
}

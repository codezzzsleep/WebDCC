import { claudeOutputOrigin, currentClaudeTaskViews, currentCodexSubagents, type ClaudeTaskViews, type CodexSubagentView, type StoredEvent } from '@webdcc/protocol';
import { store } from './store.js';
import { subagentActivities, type SubagentActivityEntry } from './subagent-activity.js';

interface SubagentViews { codex: CodexSubagentView[]; claude: ClaudeTaskViews; activities: Map<string, SubagentActivityEntry[]>; events: StoredEvent[] }
const cache = new WeakMap<StoredEvent[], { version: string; view: SubagentViews }>();

/** Share the event projection across consumers and unrelated main-agent text deltas. */
export function getSubagentViews(sessionId: string, history = false): SubagentViews {
  const session = store.getSession(sessionId), events = store.getConversationEvents(sessionId, history);
  const live = history ? [] : store.getHot(sessionId);
  const hasLiveActivity = live.some(item => item.kind === 'tool.call' || session?.agent === 'claude-code' && claudeOutputOrigin(item) !== undefined);
  const version = `${session?.agent}:${history}:${hasLiveActivity ? store.getSessionProjectionVersion(sessionId) : ''}`;
  const existing = cache.get(events);
  if (existing?.version === version) return existing.view;
  const codex = session?.agent === 'codex' ? currentCodexSubagents(events) : [];
  const claude = session?.agent === 'claude-code' ? currentClaudeTaskViews(events, live) : { tasks: [], unassignedOutputs: [] };
  const value = { codex, claude, events, activities: subagentActivities(events, codex, claude, live) };
  cache.set(events, { version, view: value }); return value;
}

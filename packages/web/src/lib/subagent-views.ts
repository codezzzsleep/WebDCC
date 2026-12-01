import { currentClaudeTaskViews, currentCodexSubagents, type ClaudeTaskViews, type CodexSubagentView, type StoredEvent } from '@webdcc/protocol';
import { store } from './store.js';
import { subagentActivities, type SubagentActivityEntry } from './subagent-activity.js';

interface SubagentViews { codex: CodexSubagentView[]; claude: ClaudeTaskViews; activities: Map<string, SubagentActivityEntry[]>; events: StoredEvent[] }
let version = -1;
const cache = new Map<string, SubagentViews>();

/** Share one projection between header, timeline and reader per store update. */
export function getSubagentViews(sessionId: string, history = false): SubagentViews {
  if (version !== store.getVersion()) { cache.clear(); version = store.getVersion(); }
  const key = JSON.stringify([sessionId, history]);
  const existing = cache.get(key);
  if (existing) return existing;
  const session = store.getSession(sessionId), events = store.getConversationEvents(sessionId, history);
  const codex = session?.agent === 'codex' ? currentCodexSubagents(events) : [];
  const live = history ? [] : store.getHot(sessionId);
  const claude = session?.agent === 'claude-code' ? currentClaudeTaskViews(events, live) : { tasks: [], unassignedOutputs: [] };
  const value = { codex, claude, events, activities: subagentActivities(events, codex, claude, live) };
  cache.set(key, value); return value;
}

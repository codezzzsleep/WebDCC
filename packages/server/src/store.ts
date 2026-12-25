import { storedRecoveryEvents } from './native-recovery-events.js';
import type {
  DraftDto,
  EventData,
  EventKind,
  FeedPatch,
  FileDto,
  ProviderDto,
  SessionDto,
  SessionUsageResponse,
  StoredEvent,
  WorkspaceDto,
  WatchdogJob,
  WatchdogSettings,
  PermissionState,
  InputContent,
  InteractionKind,
  InteractionEventResponse,
  PendingApprovalsResponse,
  ConversationState,
  ConversationReset,
  QueueSnapshot,
  QueuedInput,
  CodexSubagentPreferences,
  ExtensionPreferences,
  ExtensionSettings,
} from '@webdcc/protocol';
import { initialPermissions, isClaudeQueryConfiguration, isCodexSubagentPreferences, isDshQuestionAnswers, isInputContent, isQueueInputReorderable, normalizeQuestionAnswer, publicInputContent, ulid } from '@webdcc/protocol';
import type { Db } from './db.js';
import { CommandJournal, payloadHash } from './command-journal.js';
import { NativeHistoryStore } from './native-history.js';
import { InteractionStore } from './interactions.js';
import { NativeOwnerStore } from './native-owners.js';
import { NativeEventStore } from './native-events.js';
import { NativeProjectionContexts } from './native-projection-context.js';
import { recoverNativeTerminalResults, type NativeTerminalResultsOptions } from './native-terminal-results.js';
import { storedNativeTerminalEvents, storedNativeTurnOutcomeSource } from './native-turn-outcome-reader.js';
import { recoverNativeHot, type HotSnapshot } from './native-hot-recovery.js';
import { recoverCompletedSnapshot } from './native-completed-snapshot.js';
import { NativeReconciliationStore } from './native-reconciliation.js';
import { NativeActionStore } from './native-actions.js';
import { InputAdmissionStore } from './input-admission.js';
import { readSessionUsage } from './session-usage.js';
import { readSessionResources } from './session-resources.js';
import { conversationInputs, sessionArtifacts, type BrowserQuery } from './session-browser.js';
import { readMessagePins, setMessagePin } from './message-pins.js';
import { artifactForm, artifactSubmissions, saveArtifactSubmission } from './artifact-submissions.js';
import { ArtifactIndex } from './artifact-index.js';
import { resolve } from 'node:path';
import { channel } from 'node:diagnostics_channel';
import type Database from 'better-sqlite3';

// Scope the lookup to user input even when the planner favors scanning all events in a session.
const sessionsWithLastInput = `SELECT sessions.*, (SELECT MAX(at) FROM events
  WHERE session_id = sessions.id AND kind = 'user.message') AS last_used_at FROM sessions`;

const sqlitePerformance = channel('webdcc.performance.v1');

function measureSqlite<T>(operation: string, fn: () => T): T {
  const started = performance.now();
  try {
    const result = fn();
    sqlitePerformance.publish({ kind: 'sqlite', operation, durationMs: performance.now() - started, failed: false });
    return result;
  } catch (error) {
    sqlitePerformance.publish({ kind: 'sqlite', operation, durationMs: performance.now() - started, failed: true });
    throw error;
  }
}

interface SessionRow {
  last_used_at?: string | null;
  id: string;
  workspace_id: string;
  agent: string;
  native_id: string | null;
  history_projection?: string | null;
  title: string | null;
  provider_id: string | null;
  model: string | null;
  reasoning_effort: string | null;
  access_mode: string | null;
  permission_state?: string | null;
  status: string;
  pinned: number;
  archived: number;
  last_seq: number;
  native_meta: string | null;
  parent_id?: string | null;
  handoff_kind?: SessionDto['handoffKind'] | null;
  created_at: string;
  updated_at: string;
}

interface EventRow {
  native_envelope_id?: number | null;
  session_id: string;
  seq: number;
  turn_id: string;
  item_key: string;
  kind: string;
  native_seq: number | null;
  data: string;
  native: string | null;
  at: string;
  late: number;
}

export interface ProviderRecord {
  id: string;
  name: string;
  baseUrl: string;
  source: string;
  sourceKey: string | null;
  endpoints: string | null;
  note: string | null;
  protocols: string[];
  models: string[];
  modelDetails: NonNullable<ProviderDto['modelDetails']>;
  codexCatalogPath: string | null;
  claudeSonnetModel: string | null;
  secretRef: string;
  createdAt: string;
}

interface ProviderDbRow {
  id: string;
  name: string;
  base_url: string;
  protocols: string;
  models: string;
  model_details: string | null;
  codex_catalog_path: string | null;
  claude_sonnet_model: string | null;
  secret_ref: string;
  created_at: string;
  source: string | null;
  source_key: string | null;
  endpoints: string | null;
  note: string | null;
}

function toProviderRecord(row: ProviderDbRow): ProviderRecord {
  const rawModels = JSON.parse(row.models) as unknown;
  const modelIds = Array.isArray(rawModels) ? rawModels.filter((model): model is string => typeof model === 'string' && model !== '') : [];
  const rawDetails = row.model_details === null ? [] : JSON.parse(row.model_details) as unknown;
  const details = Array.isArray(rawDetails)
    ? rawDetails.filter((model): model is NonNullable<ProviderDto['modelDetails']>[number] => {
      if (typeof model !== 'object' || model === null) return false;
      const value = model as Record<string, unknown>;
      return typeof value['id'] === 'string' && typeof value['name'] === 'string';
    })
    : [];
  return {
    id: row.id,
    name: row.name,
    baseUrl: row.base_url,
    protocols: JSON.parse(row.protocols) as string[],
    models: modelIds,
    modelDetails: modelIds.map((id) => details.find((model) => model.id === id) ?? { id, name: id }),
    codexCatalogPath: row.codex_catalog_path,
    claudeSonnetModel: row.claude_sonnet_model,
    secretRef: row.secret_ref,
    createdAt: row.created_at,
    source: row.source ?? 'manual',
    sourceKey: row.source_key,
    endpoints: row.endpoints,
    note: row.note,
  };
}

interface FileRow {
  id: string;
  sha256: string;
  name: string;
  mime: string;
  size: number;
  created_at: string;
}

interface UploadRow {
  id: string;
  sha256: string;
  name: string;
  mime: string;
  size: number;
  received: string;
  created_at: string;
  session_id: string | null;
}

export interface AppendEventInput {
  nativeEnvelopeId?: number;
  sessionId: string;
  turnId: string | null;
  itemKey: string;
  kind: EventKind;
  data: EventData[EventKind];
  native?: unknown;
  nativeSeq?: number;
  late?: boolean;
  at?: string;
}

export interface LegacyRecoveryBoundary {
  started: StoredEvent;
  uncertainNotice?: StoredEvent;
}

export interface CreateSessionInput {
  workspaceId: string;
  agent: string;
  providerId?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  accessMode?: string | null;
  title?: string | null;
  parentId?: string | null;
  handoffKind?: SessionDto['handoffKind'];
}

function toSessionDto(row: SessionRow): SessionDto {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    agent: row.agent,
    ...(row.history_projection == null ? {} : { historyProjection: JSON.parse(row.history_projection) as SessionDto['historyProjection'] }),
    ...(row.native_id === null ? {} : { nativeId: row.native_id }),
    ...(row.title === null ? {} : { title: row.title }),
    providerId: row.provider_id,
    ...(row.model === null ? {} : { model: row.model }),
    ...(row.reasoning_effort === null ? {} : { reasoningEffort: row.reasoning_effort }),
    ...(row.access_mode === null ? {} : { accessMode: row.access_mode }),
    permissions: row.permission_state == null ? initialPermissions(row.access_mode) : JSON.parse(row.permission_state) as PermissionState,
    ...(row.parent_id === null || row.parent_id === undefined ? {} : { parentId: row.parent_id }),
    ...(row.handoff_kind == null ? {} : { handoffKind: row.handoff_kind }),
    status: row.status as SessionDto['status'],
    pinned: row.pinned === 1,
    archived: row.archived === 1,
    lastSeq: row.last_seq,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.last_used_at == null ? {} : { lastUsedAt: row.last_used_at }),
  };
}

function toEvent(row: EventRow): StoredEvent {
  return {
    sessionId: row.session_id,
    seq: row.seq,
    turnId: row.turn_id === '' ? null : row.turn_id,
    itemKey: row.item_key,
    at: row.at,
    kind: row.kind as EventKind,
    data: JSON.parse(row.data) as EventData[EventKind],
    ...(row.native === null ? {} : { native: JSON.parse(row.native) as unknown }),
    ...(row.native_seq === null ? {} : { nativeSeq: row.native_seq }),
    ...(row.late === 1 ? { late: true } : {}),
    ...(row.native_envelope_id == null ? {} : { nativeEnvelopeId: row.native_envelope_id }),
  };
}

function toWatchdogJob(data: string): WatchdogJob {
  const job = JSON.parse(data) as WatchdogJob;
  return { ...job, retries: job.retries ?? Math.max(0, job.attempts - job.handoffs) };
}

export class Store {
  private readonly feedMaintenance = new Map<string, number>();
  private readonly selectSessionSeq;
  private readonly insertEvent;
  private readonly updateSessionSeq;
  private readonly saveDraft;
  private readonly appendEventTx: Database.Transaction<(event: AppendEventInput, at: string) => StoredEvent>;
  readonly journal: CommandJournal;
  readonly nativeHistory: NativeHistoryStore;
  readonly interactions: InteractionStore;
  readonly nativeOwners: NativeOwnerStore;
  readonly nativeEvents: NativeEventStore;
  readonly projectionContexts: NativeProjectionContexts;
  readonly reconciliations: NativeReconciliationStore;
  readonly nativeActions: NativeActionStore;
  readonly inputAdmissions: InputAdmissionStore;
  readonly artifacts: ArtifactIndex;
  constructor(private readonly db: Db) {
    this.selectSessionSeq = db.prepare('SELECT last_seq FROM sessions WHERE id = ?');
    this.insertEvent = db.prepare(`INSERT INTO events (session_id, seq, turn_id, item_key, kind, native_seq, data, native, at, late, native_envelope_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this.updateSessionSeq = db.prepare('UPDATE sessions SET last_seq = ?, updated_at = ? WHERE id = ?');
    this.saveDraft = db.prepare(`INSERT INTO drafts (session_id, text, file_ids, content_parts, revision, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET text = excluded.text, file_ids = excluded.file_ids, content_parts = excluded.content_parts, revision = excluded.revision, updated_at = excluded.updated_at`);
    this.journal = new CommandJournal(db); this.nativeHistory = new NativeHistoryStore(db, this); this.interactions = new InteractionStore(db);
    this.nativeOwners = new NativeOwnerStore(db); this.nativeEvents = new NativeEventStore(db); this.reconciliations = new NativeReconciliationStore(db, this); this.nativeActions = new NativeActionStore(db);
    this.projectionContexts = new NativeProjectionContexts(db, this.nativeEvents, this.nativeOwners);
    this.inputAdmissions = new InputAdmissionStore(db, this);
    this.artifacts = new ArtifactIndex(db);
    this.appendEventTx = db.transaction((event: AppendEventInput, at: string) => this.appendEventInTransaction(event, at));
    this.restoreLegacyConversations();
  }

  nativeTerminalResults(sessionId: string, options: NativeTerminalResultsOptions = {}) {
    return this.db.transaction(() => {
      const session = this.getSession(sessionId);
      if (session === undefined) throw Object.assign(new Error('会话不存在'), { statusCode: 404 });
      return recoverNativeTerminalResults(storedNativeTurnOutcomeSource(this.db), session, storedNativeTerminalEvents(this.db, sessionId), options);
    })();
  }

  recoveredHot(sessionId: string): HotSnapshot {
    return this.db.transaction(() => {
      const session = this.getSession(sessionId);
      const owner = this.nativeOwners.get(sessionId);
      if (session === undefined) return { items: [] };
      if (owner !== undefined && ['opening', 'active', 'closing'].includes(owner.state)) return { items: [] };
      const events = storedRecoveryEvents(this.db, sessionId);
      const options = owner === undefined ? {} : { identity: { ownerId: owner.ownerId, generation: owner.generation, hostId: owner.hostId } };
      return { ...recoverNativeHot(this.nativeEvents, this.projectionContexts, session, events, options),
        ...recoverCompletedSnapshot(this.nativeEvents, this.projectionContexts, session, events, options) };
    })();
  }

  /** Older releases retained reset frames as unknown events. Restore only the
   * surface projection, leaving original event identities and bytes intact. */
  private restoreLegacyConversations(): void {
    if (this.db.prepare('SELECT 1 FROM app_settings WHERE key = ?').get('conversation-index-v1') !== undefined) return;
    const rows = this.db.prepare(`SELECT events.* FROM events JOIN sessions ON sessions.id = events.session_id
      WHERE sessions.agent = 'claude-code' AND events.kind = 'unknown' AND events.native IS NOT NULL ORDER BY events.session_id, events.seq`).all() as EventRow[];
    const latest = new Map<string, { row: EventRow; reset: ConversationReset; previousNativeId?: string }>();
    const seen = new Map<string, Set<string>>();
    for (const row of rows) {
      let native: Record<string, unknown>;
      try {
        const value = JSON.parse(row.native!) as unknown;
        if (value === null || typeof value !== 'object' || Array.isArray(value)) continue;
        native = value as Record<string, unknown>;
      } catch { continue; }
      if (native['type'] !== 'conversation_reset' || typeof native['new_conversation_id'] !== 'string' || native['new_conversation_id'] === ''
        || typeof native['uuid'] !== 'string' || native['uuid'] === '') continue;
      const uuids = seen.get(row.session_id) ?? new Set<string>();
      seen.set(row.session_id, uuids);
      if (uuids.has(native['uuid'])) continue;
      uuids.add(native['uuid']);
      latest.set(row.session_id, { row, reset: { id: native['new_conversation_id'], uuid: native['uuid'],
        ...(typeof native['trigger'] === 'string' ? { trigger: native['trigger'] } : {}),
        ...(typeof native['user_message_uuid'] === 'string' ? { userMessageUuid: native['user_message_uuid'] } : {}),
        ...(typeof native['timestamp'] === 'string' ? { timestamp: native['timestamp'] } : {}) },
        ...(typeof native['session_id'] === 'string' ? { previousNativeId: native['session_id'] } : {}) });
    }
    this.db.transaction(() => {
      for (const [id, { row, reset, previousNativeId }] of latest) {
        if (this.conversation(id) !== undefined) continue;
        let newerTitle = false;
        let previousTitle: string | undefined;
        const feed = this.db.prepare('SELECT patch, at FROM feed WHERE session_id = ? ORDER BY feed_seq').all(id) as { patch: string; at: string }[];
        for (const entry of feed) {
          const patch = JSON.parse(entry.patch) as FeedPatch;
          if (patch.title === undefined) continue;
          // Cross-stream order is known only from stored receipt times. Equal
          // or invalid times cannot disprove a newer explicit title.
          if (!(Date.parse(entry.at) < Date.parse(row.at))) newerTitle = true;
          else previousTitle = patch.title ?? undefined;
        }
        const conversation: ConversationState = { ...reset, resetSeq: row.seq,
          ...(previousNativeId === undefined ? {} : { previousNativeId }), ...(previousTitle === undefined ? {} : { previousTitle }) };
        this.saveConversation(id, conversation);
        if (!newerTitle) {
          this.setTitleSource(id, 'native');
          this.updateSession(id, { title: null, touch: false });
        }
        this.appendFeed(id, { conversation, ...(!newerTitle ? { title: null } : {}) });
      }
      this.db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?)').run('conversation-index-v1', '1');
    })();
  }

  watchdogSettings(): WatchdogSettings | undefined {
    const row = this.db.prepare("SELECT value FROM app_settings WHERE key = 'codex-watchdog'").get() as { value: string } | undefined;
    return row === undefined ? undefined : JSON.parse(row.value) as WatchdogSettings;
  }

  codexSubagentPreferences(sessionId: string): CodexSubagentPreferences {
    const row = this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(`codex-subagents:${sessionId}`) as { value: string } | undefined;
    if (!row) return { catalogSkill: false };
    const value: unknown = JSON.parse(row.value);
    if (!isCodexSubagentPreferences(value)) throw new Error('已保存的子 Agent 设置无效，请重新选择');
    return value;
  }

  saveCodexSubagentPreferences(sessionId: string, preferences: CodexSubagentPreferences): void {
    if (!this.getSession(sessionId) || !isCodexSubagentPreferences(preferences)) throw new Error('子 Agent 设置或会话无效');
    this.db.prepare('INSERT INTO app_settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(`codex-subagents:${sessionId}`, JSON.stringify(preferences));
  }

  saveWatchdogSettings(settings: WatchdogSettings): void {
    this.db.prepare("INSERT INTO app_settings (key, value) VALUES ('codex-watchdog', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(JSON.stringify(settings));
  }

  watchdogJobs(): WatchdogJob[] {
    return (this.db.prepare('SELECT data FROM watchdog_jobs').all() as { data: string }[]).map((row) => toWatchdogJob(row.data));
  }

  watchdogJob(sessionId: string): WatchdogJob | undefined {
    const row = this.db.prepare('SELECT data FROM watchdog_jobs WHERE session_id = ?').get(sessionId) as { data: string } | undefined;
    return row === undefined ? undefined : toWatchdogJob(row.data);
  }

  saveWatchdogJob(job: WatchdogJob): void {
    this.db.prepare('INSERT INTO watchdog_jobs (session_id, data) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET data = excluded.data').run(job.sessionId, JSON.stringify(job));
  }

  clearWatchdogJob(sessionId: string): void {
    this.db.prepare('DELETE FROM watchdog_jobs WHERE session_id = ?').run(sessionId);
  }

  // ---------- workspaces ----------
  listWorkspaces(): WorkspaceDto[] {
    const rows = this.db.prepare(`SELECT w.id, w.name, w.path, w.created_at, w.archived,
      (SELECT count(*) FROM sessions s WHERE s.workspace_id = w.id) AS session_count
      FROM workspaces w ORDER BY w.created_at ASC`).all() as { id: string; name: string; path: string; created_at: string; archived: number; session_count: number }[];
    return rows.map(row => ({ id: row.id, name: row.name, path: row.path, createdAt: row.created_at,
      ...(row.archived === 1 ? { archived: true } : {}), sessionCount: row.session_count }));
  }

  getWorkspace(id: string): WorkspaceDto | undefined {
    const row = this.db
      .prepare('SELECT id, name, path, created_at, archived FROM workspaces WHERE id = ?')
      .get(id) as { id: string; name: string; path: string; created_at: string; archived: number } | undefined;
    return row === undefined ? undefined : { id: row.id, name: row.name, path: row.path, createdAt: row.created_at, ...(row.archived === 1 ? { archived: true } : {}) };
  }

  findWorkspaceByPath(path: string): WorkspaceDto | undefined {
    const row = this.db.prepare('SELECT id FROM workspaces WHERE path = ?').get(path) as { id: string } | undefined;
    return row === undefined ? undefined : this.getWorkspace(row.id);
  }

  createWorkspace(name: string, path: string): WorkspaceDto {
    const id = ulid();
    const at = new Date().toISOString();
    this.db.prepare('INSERT INTO workspaces (id, name, path, created_at) VALUES (?, ?, ?, ?)').run(id, name, path, at);
    return { id, name, path, createdAt: at };
  }

  archiveWorkspace(id: string, archived: boolean): WorkspaceDto {
    if (this.db.prepare('UPDATE workspaces SET archived = ? WHERE id = ?').run(archived ? 1 : 0, id).changes !== 1)
      throw Object.assign(new Error('工作区不存在'), { statusCode: 404 });
    return this.getWorkspace(id)!;
  }

  removeEmptyWorkspace(id: string): void {
    this.db.transaction(() => {
      if (this.getWorkspace(id) === undefined) return; // lost DELETE responses can be retried
      if (this.db.prepare('SELECT 1 FROM sessions WHERE workspace_id = ? LIMIT 1').get(id) !== undefined)
        throw Object.assign(new Error('工作区中仍有会话，请归档工作区以保留历史'), { statusCode: 409 });
      this.db.prepare('DELETE FROM workspaces WHERE id = ?').run(id);
    }).immediate();
  }

  // ---------- sessions ----------
  listSessions(includeArchived = false): SessionDto[] {
    const sql = `${sessionsWithLastInput} ${includeArchived ? '' : 'WHERE archived = 0'}
      ORDER BY pinned DESC, COALESCE(last_used_at, created_at) DESC`;
    return (this.db.prepare(sql).all() as SessionRow[]).map(toSessionDto);
  }

  listSessionsByWorkspace(workspaceId: string): SessionDto[] {
    return (this.db
      .prepare(`${sessionsWithLastInput} WHERE workspace_id = ? AND archived = 0 ORDER BY pinned DESC, COALESCE(last_used_at, created_at) DESC`)
      .all(workspaceId) as SessionRow[]).map(toSessionDto);
  }

  getSession(id: string): SessionDto | undefined {
    const row = this.db.prepare(`${sessionsWithLastInput} WHERE sessions.id = ?`).get(id) as SessionRow | undefined;
    if (row === undefined) return undefined;
    const conversation = this.conversation(id);
    return { ...toSessionDto(row), ...(conversation === undefined ? {} : { conversation }) };
  }

  conversation(id: string): ConversationState | undefined {
    const row = this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(`conversation:${id}`) as { value: string } | undefined;
    return row === undefined ? undefined : JSON.parse(row.value) as ConversationState;
  }

  saveConversation(id: string, conversation: ConversationState): void {
    this.db.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(`conversation:${id}`, JSON.stringify(conversation));
  }

  hasConversationReset(id: string, uuid: string): boolean {
    return this.db.prepare(`SELECT 1 FROM events WHERE session_id = ? AND
      ((item_key = ? AND kind = 'notice') OR (kind = 'unknown'
        AND json_extract(CASE WHEN json_valid(native) THEN native END, '$.type') = 'conversation_reset'
        AND json_extract(CASE WHEN json_valid(native) THEN native END, '$.uuid') = ?
        AND typeof(json_extract(CASE WHEN json_valid(native) THEN native END, '$.new_conversation_id')) = 'text'
        AND json_extract(CASE WHEN json_valid(native) THEN native END, '$.new_conversation_id') != '')) LIMIT 1`)
      .get(id, `conversation-reset-${uuid}`, uuid) !== undefined;
  }

  applyConversationReset(id: string, reset: ConversationReset, native: unknown, nativeEnvelopeId: number, previousNativeId: string):
    { stored: StoredEvent; patch: FeedPatch; feedSeq: number } | undefined {
    return this.db.transaction(() => {
      if (this.hasConversationReset(id, reset.uuid)) return undefined;
      const previous = this.getSession(id);
      const stored = this.appendEvent({ sessionId: id, turnId: null, itemKey: `conversation-reset-${reset.uuid}`, kind: 'notice',
        data: { level: 'info', text: '已开始新的对话', nativeType: 'conversation_reset', contextReset: reset }, native, nativeEnvelopeId });
      const conversation: ConversationState = { ...reset, resetSeq: stored.seq,
        ...(previousNativeId === '' ? {} : { previousNativeId }), ...(previous?.title === undefined ? {} : { previousTitle: previous.title }) };
      this.saveConversation(id, conversation);
      this.setTitleSource(id, 'native');
      this.updateSession(id, { title: null });
      const patch: FeedPatch = { title: null, conversation };
      return { stored, patch, feedSeq: this.appendFeed(id, patch) };
    })();
  }

  createSession(input: CreateSessionInput): SessionDto {
    const id = ulid();
    const at = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO sessions (id, workspace_id, agent, provider_id, model, reasoning_effort, access_mode, permission_state, status, title, parent_id, handoff_kind, last_seq, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'idle', ?, ?, ?, 0, ?, ?)`,
      )
      .run(id, input.workspaceId, input.agent, input.providerId ?? null, input.model ?? null, input.reasoningEffort ?? null, input.accessMode ?? null, JSON.stringify(initialPermissions(input.accessMode)), input.title ?? null, input.parentId ?? null, input.parentId == null ? null : input.handoffKind ?? 'manual', at, at);
    return this.getSession(id) as SessionDto;
  }

  deleteSession(id: string): void {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM app_settings WHERE key = ?').run(`message-pins:${id}`);
      this.db.prepare('DELETE FROM app_settings WHERE key = ?').run(`codex-subagents:${id}`);
      this.db.prepare('DELETE FROM app_settings WHERE key = ?').run(`conversation:${id}`);
      this.db.prepare("DELETE FROM app_settings WHERE key LIKE 'continued-turn:%' AND value = ?").run(id);
      this.db.prepare('DELETE FROM events WHERE session_id = ?').run(id);
      this.db.prepare('DELETE FROM feed WHERE session_id = ?').run(id);
      this.db.prepare('DELETE FROM drafts WHERE session_id = ?').run(id);
      this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    }).immediate();
  }

  updateSession(
    id: string,
    patch: {
      title?: string | null;
      status?: SessionDto['status'];
      nativeId?: string | null;
      model?: string | null;
      reasoningEffort?: string | null;
      accessMode?: string | null;
      permissions?: PermissionState;
      providerId?: string | null;
      pinned?: boolean;
      archived?: boolean;
      nativeMeta?: string | null;
      touch?: boolean;
    },
  ): SessionDto | undefined {
    const sets: string[] = [];
    const values: unknown[] = [];
    const push = (column: string, value: unknown): void => {
      sets.push(`${column} = ?`);
      values.push(value);
    };
    if (patch.title !== undefined) push('title', patch.title);
    if (patch.status !== undefined) push('status', patch.status);
    if (patch.nativeId !== undefined) push('native_id', patch.nativeId);
    if (patch.model !== undefined) push('model', patch.model);
    if (patch.reasoningEffort !== undefined) push('reasoning_effort', patch.reasoningEffort);
    if (patch.accessMode !== undefined) push('access_mode', patch.accessMode);
    if (patch.permissions !== undefined) push('permission_state', JSON.stringify(patch.permissions));
    if (patch.providerId !== undefined) push('provider_id', patch.providerId);
    if (patch.pinned !== undefined) push('pinned', patch.pinned ? 1 : 0);
    if (patch.archived !== undefined) push('archived', patch.archived ? 1 : 0);
    if (patch.nativeMeta !== undefined) push('native_meta', patch.nativeMeta);
    if (patch.touch !== false) push('updated_at', new Date().toISOString());
    if (sets.length === 0) return this.getSession(id);
    values.push(id);
    this.db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    return this.getSession(id);
  }

  // ---------- providers ----------
  listProviders(): ProviderRecord[] {
    return (this.db.prepare('SELECT * FROM providers ORDER BY created_at ASC').all() as ProviderDbRow[]).map(toProviderRecord);
  }

  getProvider(id: string): ProviderRecord | undefined {
    const row = this.db.prepare('SELECT * FROM providers WHERE id = ?').get(id) as ProviderDbRow | undefined;
    return row === undefined ? undefined : toProviderRecord(row);
  }

  createProvider(input: {
    id: string;
    name: string;
    baseUrl: string;
    protocols: string[];
    models: string[];
    modelDetails?: NonNullable<ProviderDto['modelDetails']>;
    secretRef: string;
    codexCatalogPath: string | null;
    claudeSonnetModel?: string | null;
    source?: string;
    sourceKey?: string | null;
    endpoints?: string | null;
    note?: string | null;
  }): ProviderRecord {
    const at = new Date().toISOString();
    this.db
      .prepare(
        'INSERT INTO providers (id, name, base_url, protocols, secret_ref, models, model_details, codex_catalog_path, claude_sonnet_model, created_at, source, source_key, endpoints, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        input.id,
        input.name,
        input.baseUrl,
        JSON.stringify(input.protocols),
        input.secretRef,
        JSON.stringify(input.models),
        JSON.stringify(input.modelDetails ?? input.models.map((id) => ({ id, name: id }))),
        input.codexCatalogPath,
        input.claudeSonnetModel ?? null,
        at,
        input.source ?? 'manual',
        input.sourceKey ?? null,
        input.endpoints ?? null,
        input.note ?? null,
      );
    return {
      id: input.id,
      name: input.name,
      baseUrl: input.baseUrl,
      protocols: input.protocols,
      models: input.models,
      modelDetails: input.modelDetails ?? input.models.map((id) => ({ id, name: id })),
      codexCatalogPath: input.codexCatalogPath,
      claudeSonnetModel: input.claudeSonnetModel ?? null,
      secretRef: input.secretRef,
      createdAt: at,
      source: input.source ?? 'manual',
      sourceKey: input.sourceKey ?? null,
      endpoints: input.endpoints ?? null,
      note: input.note ?? null,
    };
  }

  updateProvider(
    id: string,
    patch: { secretRef?: string; name?: string; baseUrl?: string; endpoints?: string | null; protocols?: string[]; models?: string[]; modelDetails?: NonNullable<ProviderDto['modelDetails']>; codexCatalogPath?: string | null; claudeSonnetModel?: string | null },
  ): ProviderRecord | undefined {
    const sets: string[] = [];
    const values: unknown[] = [];
    if (patch.secretRef !== undefined) { sets.push('secret_ref = ?'); values.push(patch.secretRef); }
    if (patch.name !== undefined) { sets.push('name = ?'); values.push(patch.name); }
    if (patch.baseUrl !== undefined) { sets.push('base_url = ?'); values.push(patch.baseUrl); }
    if (patch.endpoints !== undefined) { sets.push('endpoints = ?'); values.push(patch.endpoints); }
    if (patch.protocols !== undefined) { sets.push('protocols = ?'); values.push(JSON.stringify(patch.protocols)); }
    if (patch.models !== undefined) { sets.push('models = ?'); values.push(JSON.stringify(patch.models)); }
    if (patch.modelDetails !== undefined) { sets.push('model_details = ?'); values.push(JSON.stringify(patch.modelDetails)); }
    if (patch.codexCatalogPath !== undefined) { sets.push('codex_catalog_path = ?'); values.push(patch.codexCatalogPath); }
    if (patch.claudeSonnetModel !== undefined) { sets.push('claude_sonnet_model = ?'); values.push(patch.claudeSonnetModel); }
    if (sets.length > 0) {
      values.push(id);
      this.db.prepare(`UPDATE providers SET ${sets.join(', ')} WHERE id = ?`).run(...values);
    }
    return this.getProvider(id);
  }

  /** 用户改过名字的会话不会被原生或 AI 标题覆盖（C1 / SES-01） */
  setTitleSource(sessionId: string, source: 'user' | 'native' | 'ai' | 'fallback'): void {
    this.db.prepare('UPDATE sessions SET title_source = ? WHERE id = ?').run(source, sessionId);
  }

  titleSource(sessionId: string): 'user' | 'native' | 'ai' | 'fallback' | null {
    const row = this.db.prepare('SELECT title_source FROM sessions WHERE id = ?').get(sessionId) as { title_source: string | null } | undefined;
    if (row === undefined || row.title_source === null) return null;
    if (row.title_source === 'user' || row.title_source === 'native' || row.title_source === 'ai' || row.title_source === 'fallback') {
      return row.title_source;
    }
    return 'native';
  }

  providerLocalState(): string | undefined {
    return (this.db.prepare("SELECT value FROM app_settings WHERE key = 'provider-local-state-v1'").get() as { value: string } | undefined)?.value;
  }

  saveProviderLocalState(value: string): void {
    this.db.prepare("INSERT INTO app_settings(key,value) VALUES ('provider-local-state-v1',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(value);
  }

  assertProviderUnused(id: string): void {
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM sessions WHERE provider_id = ?').get(id) as { count: number };
    if (row.count > 0) throw Object.assign(new Error(`此 Provider 仍被 ${row.count} 个会话使用，无法删除；请保留原会话的连接配置`), { statusCode: 409 });
  }

  deleteProvider(id: string): void {
    this.db.transaction(() => {
      this.assertProviderUnused(id);
      this.db.prepare('DELETE FROM providers WHERE id = ?').run(id);
    })();
  }

  // ---------- events ----------
  lastSeq(sessionId: string): number {
    const row = this.db.prepare('SELECT last_seq FROM sessions WHERE id = ?').get(sessionId) as
      | { last_seq: number }
      | undefined;
    return row?.last_seq ?? 0;
  }

  /** seq 分配与事件写入在同一事务（SPEC 11.2） */
  appendEvent(input: AppendEventInput): StoredEvent {
    // Redact content, while retaining IDs, lifecycle enums and form contracts.
    // A secret such as "answered" must not turn a confirmed status into stars.
    const data = input.data as unknown as Record<string, unknown>;
    const contentFields: Partial<Record<EventKind, string[]>> = {
      'user.message': ['text'], 'assistant.message': ['text'], reasoning: ['text'], error: ['message'],
      'structured.output': ['value', 'rawText', 'errors'],
      command: ['command', 'label', 'outputTail'], 'file.read': ['label'],
      'tool.call': ['label', 'input', 'output'], goal: ['objective'], notice: ['text'],
      question: ['prompt', 'header'], 'approval.request': ['title', 'detail', 'reason', 'planMarkdown'],
    };
    const sanitized = { ...data };
    for (const field of contentFields[input.kind] ?? []) if (field in data) sanitized[field] = this.nativeEvents.redact(data[field]);
    if (input.kind === 'internal' && isClaudeQueryConfiguration(data['claudeConfiguration'])) {
      const configuration = data['claudeConfiguration']; const outputFormat = configuration.options.outputFormat;
      if (outputFormat !== undefined) sanitized['claudeConfiguration'] = { ...configuration, options: { ...configuration.options,
        outputFormat: { ...outputFormat, schema: this.nativeEvents.redact(outputFormat.schema) } } };
    }
    if ((input.kind === 'file.change' || input.kind === 'turn.diff') && Array.isArray(data['changes'])) sanitized['changes'] = data['changes'].map((change: Record<string, unknown>) => ({
      ...change, ...('diff' in change ? { diff: this.nativeEvents.redact(change['diff']) } : {}), ...('note' in change ? { note: this.nativeEvents.redact(change['note']) } : {}),
    }));
    if (input.kind === 'question' && Array.isArray(data['options'])) sanitized['options'] = data['options'].map((option: Record<string, unknown>) => ({ ...option,
      label: this.nativeEvents.redact(option['label']), ...('description' in option ? { description: this.nativeEvents.redact(option['description']) } : {}),
    }));
    input = { ...input, data: sanitized as unknown as StoredEvent['data'],
      ...(input.native === undefined ? {} : { native: this.nativeEvents.policyValue(input.sessionId, input.native) }) };
    const at = input.at ?? new Date().toISOString();
    return measureSqlite('appendEvent', () => this.appendEventTx.immediate(input, at));
  }

  private appendEventInTransaction(event: AppendEventInput, at: string): StoredEvent {
    const current = this.selectSessionSeq.get(event.sessionId) as
      | { last_seq: number }
      | undefined;
    if (current === undefined) throw new Error(`会话不存在：${event.sessionId}`);
    const seq = current.last_seq + 1;
    this.insertEvent.run(
      event.sessionId,
      seq,
      event.turnId ?? '',
      event.itemKey,
      event.kind,
      event.nativeSeq ?? null,
      JSON.stringify(event.data),
      event.native === undefined ? null : JSON.stringify(event.native),
      at,
      event.late === true ? 1 : 0,
      event.nativeEnvelopeId ?? null,
    );
    this.updateSessionSeq.run(seq, at, event.sessionId);
    const stored: StoredEvent = {
      sessionId: event.sessionId,
      seq,
      turnId: event.turnId,
      itemKey: event.itemKey,
      at,
      kind: event.kind,
      data: event.data,
      ...(event.native === undefined ? {} : { native: event.native }),
      ...(event.nativeSeq === undefined ? {} : { nativeSeq: event.nativeSeq }),
      ...(event.late === true ? { late: true } : {}),
      ...(event.nativeEnvelopeId === undefined ? {} : { nativeEnvelopeId: event.nativeEnvelopeId }),
    };
    this.interactions.observe(stored);
    if (event.nativeEnvelopeId !== undefined) this.nativeEvents.projected(event.nativeEnvelopeId, seq);
    // A derived-cache failure must not discard a native event. The unchanged
    // watermark causes the next catalog read to repair the missing range.
    try { this.artifacts.observe(stored); } catch { /* Rebuild from durable events on the next read. */ }
    return stored;
  }

  listEvents(sessionId: string, opts: { after?: number; before?: number; limit?: number } = {}): StoredEvent[] {
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 500);
    const clauses = ['session_id = ?'];
    const values: unknown[] = [sessionId];
    if (opts.after !== undefined) {
      clauses.push('seq > ?');
      values.push(opts.after);
    }
    if (opts.before !== undefined) {
      clauses.push('seq < ?');
      values.push(opts.before);
    }
    values.push(limit);
    // 只给 before 时是"向前翻页"，要取紧邻 before 之前的 limit 条：先 DESC 再反转（SPEC 7.5）
    const descending = opts.before !== undefined && opts.after === undefined;
    const rows = this.db
      .prepare(`SELECT * FROM events WHERE ${clauses.join(' AND ')} ORDER BY seq ${descending ? 'DESC' : 'ASC'} LIMIT ?`)
      .all(...values) as EventRow[];
    if (descending) rows.reverse();
    return rows.map(toEvent);
  }

  turnInputs(sessionId: string, turnId: string): StoredEvent[] {
    const first = this.db.prepare("SELECT * FROM events WHERE session_id = ? AND turn_id = ? AND kind = 'user.message' ORDER BY seq LIMIT 1").get(sessionId, turnId) as EventRow | undefined;
    const recent = this.db.prepare("SELECT * FROM events WHERE session_id = ? AND turn_id = ? AND kind = 'user.message' ORDER BY seq DESC LIMIT 20").all(sessionId, turnId) as EventRow[];
    const rows = new Map(recent.map(row => [row.seq, row]));
    if (first !== undefined) rows.set(first.seq, first);
    return [...rows.values()].sort((a, b) => a.seq - b.seq).map(toEvent);
  }

  sessionUsage(sessionId: string): SessionUsageResponse | undefined {
    return this.db.transaction(() => {
      const session = this.getSession(sessionId);
      return session === undefined ? undefined : readSessionUsage(this.db, session);
    })();
  }

  allEvents(sessionId: string): StoredEvent[] {
    return (this.db.prepare('SELECT * FROM events WHERE session_id = ? ORDER BY seq ASC').all(sessionId) as EventRow[]).map(
      toEvent,
    );
  }

  eventsOfKinds(sessionId: string, kinds: readonly EventKind[]): StoredEvent[] {
    if (kinds.length === 0) return [];
    return (this.db.prepare(`SELECT * FROM events WHERE session_id = ? AND kind IN (${kinds.map(() => '?').join(',')}) ORDER BY seq`)
      .all(sessionId, ...kinds) as EventRow[]).map(toEvent);
  }

  eventsForTurn(sessionId: string, turnId: string): StoredEvent[] {
    return (this.db.prepare('SELECT * FROM events WHERE session_id = ? AND turn_id = ? ORDER BY seq')
      .all(sessionId, turnId) as EventRow[]).map(toEvent);
  }

  /** Task reducers inspect native system frames as well as typed projections. */
  sessionControlEvents(sessionId: string): StoredEvent[] {
    return (this.db.prepare(`SELECT * FROM events WHERE session_id = ? AND
      (kind IN ('internal', 'question', 'tool.call', 'turn.started', 'turn.completed') OR json_extract(native, '$.type') = 'system') ORDER BY seq`)
      .all(sessionId) as EventRow[]).map(toEvent);
  }

  /** Read the newest legacy turn without a matching terminal event.
   * The kind and turn indexes avoid hydrating unrelated conversation bodies. */
  legacyRecoveryBoundary(sessionId: string): LegacyRecoveryBoundary | undefined {
    const startedRow = this.db.prepare(`SELECT started.* FROM events AS started
      WHERE started.session_id = ? AND started.kind = 'turn.started'
        AND NOT EXISTS (SELECT 1 FROM app_settings WHERE key = 'continued-turn:' || started.turn_id AND value = started.session_id)
        AND NOT EXISTS (
          SELECT 1 FROM events AS completed
          WHERE completed.session_id = started.session_id
            AND completed.turn_id IS started.turn_id
            AND completed.kind = 'turn.completed'
        )
      ORDER BY started.seq DESC
      LIMIT 1`).get(sessionId) as EventRow | undefined;
    if (startedRow === undefined) return undefined;

    const started = toEvent(startedRow);
    const uncertainNotice = this.db.prepare(`SELECT * FROM events
      WHERE session_id = ? AND kind = 'notice' AND item_key = ?
      ORDER BY seq DESC LIMIT 1`).get(sessionId, `turn-uncertain-${started.turnId}`) as EventRow | undefined;
    return { started, ...(uncertainNotice === undefined ? {} : { uncertainNotice: toEvent(uncertainNotice) }) };
  }

  hasEvent(sessionId: string, filter: { kind?: EventKind; turnId?: string; itemKey?: string }): boolean {
    const clauses = ['session_id = ?']; const values = [sessionId];
    const filters: [string, string | undefined][] = [['kind', filter.kind], ['turn_id', filter.turnId], ['item_key', filter.itemKey]];
    for (const [column, value] of filters) {
      if (value === undefined) continue;
      clauses.push(`${column} = ?`); values.push(value);
    }
    return this.db.prepare(`SELECT 1 FROM events WHERE ${clauses.join(' AND ')} LIMIT 1`).get(...values) !== undefined;
  }

  sessionResources(sessionId: string) {
    return this.db.transaction(() => {
      const session = this.getSession(sessionId);
      if (session === undefined) throw Object.assign(new Error('会话不存在'), { statusCode: 404 });
      const workspace = this.getWorkspace(session.workspaceId);
      if (workspace === undefined) throw Object.assign(new Error('工作区不存在'), { statusCode: 404 });
      return readSessionResources(this.db, session, workspace.path);
    })();
  }

  messagePins(sessionId: string) { return readMessagePins(this.db, sessionId); }
  setMessagePin(sessionId: string, seq: number, pinned: boolean) { return setMessagePin(this.db, sessionId, seq, pinned); }

  extensionSettings(scope = 'default'): ExtensionSettings {
    if (typeof scope !== 'string' || scope.length > 512) throw Object.assign(new Error('扩展范围无效'), { statusCode: 400 });
    const parse = (key: string): ExtensionPreferences => {
      const row = this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(`extensions:${key}`) as { value: string } | undefined;
      return row ? JSON.parse(row.value) as ExtensionPreferences : { codex: 'inherit', 'claude-code': 'inherit', dsh: 'inherit' };
    };
    const chain = ['default'];
    if (scope.startsWith('workspace:')) {
      if (!this.getWorkspace(scope.slice(10))) throw Object.assign(new Error('工作区不存在'), { statusCode: 404 });
      chain.push(scope);
    } else if (scope.startsWith('session:')) {
      const session = this.getSession(scope.slice(8));
      if (!session) throw Object.assign(new Error('会话不存在'), { statusCode: 404 });
      chain.push(`workspace:${session.workspaceId}`, scope);
    } else if (scope !== 'default') throw Object.assign(new Error('扩展范围无效'), { statusCode: 400 });
    const values = chain.map(parse);
    const effective = { codex: false, 'claude-code': false, dsh: false };
    for (const value of values) for (const agent of ['codex', 'claude-code', 'dsh'] as const) if (value[agent] !== 'inherit') effective[agent] = value[agent] === 'on';
    return { scope, preferences: parse(scope), effective, revision: payloadHash(values) };
  }

  saveExtensionSettings(scope: string, revision: string, preferences: unknown): ExtensionSettings {
    const input = preferences as Partial<ExtensionPreferences> | null;
    if (!input || Object.keys(input).length !== 3 || !['codex', 'claude-code', 'dsh'].every(key => ['inherit', 'on', 'off'].includes(input[key as keyof ExtensionPreferences] ?? ''))) throw Object.assign(new Error('扩展选择无效'), { statusCode: 400 });
    if (input.dsh === 'on') throw Object.assign(new Error('远端DSH扩展须在实际Host的原生设置安装'), { statusCode: 400 });
    return this.db.transaction(() => {
      if (this.extensionSettings(scope).revision !== revision) throw Object.assign(new Error('扩展设置已变化，请刷新后重试'), { statusCode: 409 });
      this.db.prepare('INSERT INTO app_settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run(`extensions:${scope}`, JSON.stringify(input));
      return this.extensionSettings(scope);
    }).immediate();
  }

  browseSession(sessionId: string, kind: 'inputs' | 'artifacts', query: BrowserQuery) {
    return this.db.transaction(() => {
      const session = this.getSession(sessionId);
      if (!session) throw Object.assign(new Error('会话不存在'), { statusCode: 404 });
      if (kind === 'inputs') return conversationInputs(this.db, session, query);
      const workspace = this.getWorkspace(session.workspaceId);
      if (!workspace) throw Object.assign(new Error('工作区不存在'), { statusCode: 404 });
      this.artifacts.sync(session, workspace.path);
      return sessionArtifacts(this.artifacts, session, query);
    })();
  }

  artifactFileSource(sessionId: string, seq: number, path: string) {
    return this.db.transaction(() => {
      if (!Number.isSafeInteger(seq) || seq < 1 || typeof path !== 'string' || path.length > 8192) throw Object.assign(new Error('成果位置无效'), { statusCode: 400 });
      const session = this.getSession(sessionId);
      const workspace = session && this.getWorkspace(session.workspaceId);
      if (!session || !workspace) throw Object.assign(new Error('会话或工作区不存在'), { statusCode: 404 });
      this.artifacts.sync(session, workspace.path);
      const artifact = this.artifacts.fileSource(session, seq, resolve(workspace.path, path));
      if (!artifact) throw Object.assign(new Error('此文件不是该消息交付的成果'), { statusCode: 404 });
      return { session, workspace, artifact };
    })();
  }

  inputText(sessionId: string, seq: number) {
    if (!Number.isSafeInteger(seq) || seq < 1) throw Object.assign(new Error('输入序号无效'), { statusCode: 400 });
    if (!this.getSession(sessionId)) throw Object.assign(new Error('会话不存在'), { statusCode: 404 });
    const row = this.db.prepare("SELECT COALESCE(json_extract(data, '$.text'), '') AS text FROM events WHERE session_id = ? AND seq = ? AND kind = 'user.message'").get(sessionId, seq) as { text: string } | undefined;
    if (!row) throw Object.assign(new Error('用户输入不存在'), { statusCode: 404 });
    return { sessionId, seq, text: row.text };
  }

  artifactState(sessionId: string, seq: number, offset: number, before?: { at: string; id: string }) {
    const location = { sessionId, seq, offset };
    return { form: artifactForm(this.db, location), submissions: artifactSubmissions(this.db, location, before) };
  }

  submitArtifact(sessionId: string, seq: number, offset: number, input: unknown) {
    return saveArtifactSubmission(this.db, { sessionId, seq, offset }, input);
  }

  pendingApprovalEvents(sessionId: string, after = ''): PendingApprovalsResponse {
    return this.db.transaction(() => {
      const session = this.getSession(sessionId);
      if (session === undefined) throw Object.assign(new Error('会话不存在'), { statusCode: 404 });
      const rows = this.db.prepare("SELECT id FROM interactions WHERE session_id = ? AND kind = 'approve' AND state NOT IN ('resolved', 'cancelled') AND id > ? ORDER BY id LIMIT 51")
        .all(sessionId, after) as { id: string }[];
      const events = rows.slice(0, 50).flatMap(row => {
        const event = this.latestInteractionEvent(sessionId, 'approve', row.id).event;
        return event?.kind === 'approval.request' && event.seq > (session.conversation?.resetSeq ?? 0) ? [event] : [];
      });
      return { sessionId, events, throughSeq: session.lastSeq,
        ...(rows.length > 50 ? { nextCursor: rows[49]!.id } : {}) };
    })();
  }

  latestInteractionEvent(sessionId: string, kind: InteractionKind, interactionId: string): InteractionEventResponse {
    return this.db.transaction(() => {
      const session = this.getSession(sessionId);
      if (session === undefined) throw Object.assign(new Error('会话不存在'), { statusCode: 404 });
      const row = kind === 'answer'
        ? this.db.prepare("SELECT * FROM events WHERE session_id = ? AND kind = 'question' AND json_extract(data, '$.questionId') = ? ORDER BY seq DESC LIMIT 1").get(sessionId, interactionId)
        : this.db.prepare("SELECT * FROM events WHERE session_id = ? AND kind IN ('approval.request', 'approval.resolved') AND json_extract(data, '$.approvalId') = ? ORDER BY seq DESC LIMIT 1").get(sessionId, interactionId);
      const event = row === undefined ? null : toEvent(row as EventRow);
      const result: InteractionEventResponse = { event, throughSeq: session.lastSeq };
      if (kind === 'answer' && event?.kind === 'question' && !(event.data as EventData['question']).isSecret) {
        const interaction = this.interactions.get(sessionId, 'answer', interactionId);
        const command = interaction?.command_id == null ? undefined : this.journal.get(interaction.command_id)?.payload;
        if (command?.op === 'answer' && command.sessionId === sessionId && command.questionId === interactionId) {
          try {
            let value = command.answer;
            if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
              const object = value as Record<string, unknown>;
              if (isDshQuestionAnswers(object['answers'])) {
                value = object['answers'].find(answer => answer.id === (event.data as EventData['question']).dshQuestion?.itemId);
              } else if (!['selected', 'custom', 'text', 'value'].some(field => field in object)) value = undefined;
            }
            const answer = normalizeQuestionAnswer(value);
            result.submittedAnswer = { commandId: command.clientCommandId, selected: this.nativeEvents.redact(answer.selected) as string[],
              ...(answer.custom === undefined ? {} : { custom: this.nativeEvents.redact(answer.custom) as string }) };
          } catch { /* Older/sensitive command shapes have no public answer preview. */ }
        }
      }
      return result;
    })();
  }

  // ---------- feed ----------
  appendFeed(sessionId: string, patch: FeedPatch): number {
    return measureSqlite('appendFeed', () => {
      const at = new Date().toISOString();
      // Persist the exact event boundary for model/provider changes; timestamps
      // cannot order a native context sample received in the same millisecond.
      const storedPatch = patch.model !== undefined || patch.providerId !== undefined
        ? { ...patch, contextResetSeq: this.getSession(sessionId)?.lastSeq ?? 0 } : patch;
      const info = this.db.prepare('INSERT INTO feed (session_id, patch, at) VALUES (?, ?, ?)').run(sessionId, JSON.stringify(storedPatch), at);
      const updates = (this.feedMaintenance.get(sessionId) ?? 0) + 1;
      if (updates >= 256) {
        // Maintenance must not turn an already committed input/feed update into
        // an apparent dispatch failure. Retry after another bounded interval.
        try { this.compactFeedStatus(sessionId); } catch { /* Existing feed remains replayable. */ }
        this.feedMaintenance.set(sessionId, 0);
      } else this.feedMaintenance.set(sessionId, updates);
      return Number(info.lastInsertRowid);
    });
  }

  /** Keep status transitions for disconnected completion/unread consumers.
   * Only duplicate statuses and superseded timestamps are volatile. */
  compactFeedStatus(sessionId?: string): void {
    const scope = sessionId === undefined ? '' : 'AND old.session_id = ?';
    this.db.prepare(`DELETE FROM feed AS old WHERE EXISTS (SELECT 1 FROM json_each(old.patch))
      ${scope}
      AND NOT EXISTS (SELECT 1 FROM json_each(old.patch) AS field
        WHERE field.key NOT IN ('status', 'updatedAt', 'lastUsedAt'))
      AND (json_type(old.patch, '$.status') IS NULL OR json_extract(old.patch, '$.status') = (
        SELECT json_extract(previous.patch, '$.status') FROM feed AS previous
        WHERE previous.session_id = old.session_id AND previous.feed_seq < old.feed_seq
          AND json_type(previous.patch, '$.status') IS NOT NULL
        ORDER BY previous.feed_seq DESC LIMIT 1
      ))
      AND NOT EXISTS (SELECT 1 FROM json_each(old.patch) AS field WHERE NOT EXISTS (
        SELECT 1 FROM feed AS newer WHERE newer.session_id = old.session_id AND newer.feed_seq > old.feed_seq
          AND EXISTS (SELECT 1 FROM json_each(newer.patch) AS replacement WHERE replacement.key = field.key)
      ))`).run(...(sessionId === undefined ? [] : [sessionId]));
  }

  /** 会话状态更新与 feed 追加在同一事务（SPEC 11.2） */
  updateSessionAndFeed(
    id: string,
    patch: Parameters<Store['updateSession']>[1],
    feedPatch: FeedPatch,
  ): { session: SessionDto | undefined; feedSeq: number } {
    const tx = this.db.transaction(() => {
      const session = this.updateSession(id, patch);
      const feedSeq = this.appendFeed(id, feedPatch);
      return { session, feedSeq };
    });
    return tx();
  }

  feedSince(after: number, limit = 500): { feedSeq: number; sessionId: string; patch: FeedPatch }[] {
    const rows = this.db
      .prepare(`WITH latest_input AS (
        SELECT session_id, MAX(at) AS last_input_at FROM events WHERE kind = 'user.message' GROUP BY session_id
      )
      SELECT feed.feed_seq, feed.session_id, feed.patch, latest_input.last_input_at
        FROM feed LEFT JOIN latest_input ON latest_input.session_id = feed.session_id
        WHERE feed.feed_seq > ? ORDER BY feed.feed_seq ASC LIMIT ?`)
      .all(after, Math.min(limit, 1000)) as { feed_seq: number; session_id: string; patch: string; last_input_at: string | null }[];
    return rows.map(row => {
      const patch = JSON.parse(row.patch) as FeedPatch;
      const lastInputAt = patch.created === true ? row.last_input_at ?? undefined : undefined;
      return { feedSeq: row.feed_seq, sessionId: row.session_id, patch: lastInputAt === undefined ? patch : { ...patch, lastInputAt } };
    });
  }

  maxFeedSeq(): number {
    const row = this.db.prepare('SELECT MAX(feed_seq) AS max FROM feed').get() as { max: number | null };
    return row.max ?? 0;
  }

  queueSnapshot(sessionId: string): QueueSnapshot {
    return this.db.transaction(() => ({ inputs: this.journal.queue(sessionId), revision: this.maxFeedSeq(), orderRevision: this.journal.orderRevision(sessionId) }))();
  }

  recallQueuedInput(sessionId: string, commandId: string): { patch: FeedPatch; feedSeq: number } | undefined {
    return this.db.transaction(() => {
      const receipt = this.journal.get(commandId);
      if (receipt?.sessionId === sessionId && receipt.state === 'cancelled' && (receipt.result as { restoredToDraft?: boolean } | undefined)?.restoredToDraft === true) return undefined;
      const row = this.journal.queue(sessionId).find(input => input.commandId === commandId);
      if (row === undefined || !isQueueInputReorderable(row)) throw Object.assign(new Error('消息已离开可修改队列，请刷新后核对'), { statusCode: 409 });
      const draft = this.getDraft(sessionId);
      const recalled = row.input.contentParts === undefined ? undefined : publicInputContent(row.input.contentParts);
      const separator = draft.text && row.input.text ? '\n\n' : '';
      const text = draft.text + separator + row.input.text;
      const collaborationMode = draft.contentParts?.collaborationMode ?? recalled?.collaborationMode;
      const content: InputContent = { version: 1, ...(collaborationMode === undefined ? {} : { collaborationMode }), parts: [
        ...(draft.contentParts?.parts ?? [
          ...(draft.text === '' ? [] : [{ type: 'text' as const, text: draft.text }]),
          ...draft.fileIds.map(fileId => ({ type: 'image' as const, fileId })),
        ]),
        ...(separator === '' ? [] : [{ type: 'text' as const, text: separator }]),
        ...(recalled?.parts ?? [
          ...(row.input.text === '' ? [] : [{ type: 'text' as const, text: row.input.text }]),
          ...(row.input.images ?? []).map(({ fileId }) => ({ type: 'image' as const, fileId })),
        ]),
      ] };
      if (text.length > 1_000_000 || !isInputContent(content, text)) throw Object.assign(new Error('合并后的草稿超出输入上限，请先整理当前草稿'), { statusCode: 409 });
      const fileIds = [...new Set(content.parts.flatMap(part => 'fileId' in part ? [part.fileId] : []))];
      this.journal.cancel(sessionId, commandId);
      this.journal.state(commandId, 'cancelled', { restoredToDraft: true });
      this.setDraft(sessionId, text, fileIds, { expectedRevision: draft.revision, contentParts: content });
      const patch = { queueRevision: Date.now() };
      return { patch, feedSeq: this.appendFeed(sessionId, patch) };
    }).immediate();
  }

  reorderQueue(sessionId: string, commandIds: readonly string[], expectedRevision: string): { snapshot: QueueSnapshot; patch: FeedPatch; feedSeq: number } {
    return this.db.transaction(() => {
      this.journal.reorder(sessionId, commandIds, expectedRevision);
      const patch = { queueRevision: Date.now() };
      const feedSeq = this.appendFeed(sessionId, patch);
      return { snapshot: this.queueSnapshot(sessionId), patch, feedSeq };
    })();
  }

  replaceQueuedText(sessionId: string, commandId: string, replacementId: string, text: string, prepared: Parameters<CommandJournal['replaceQueuedText']>[4], expectedRevision: string, images?: string[], contentParts?: Parameters<CommandJournal['replaceQueuedText']>[7]): { snapshot: QueueSnapshot; patch: FeedPatch; feedSeq: number } {
    return this.db.transaction(() => {
      this.journal.replaceQueuedText(sessionId, commandId, replacementId, text, prepared, expectedRevision, images, contentParts);
      const patch = { queueRevision: Date.now() };
      const feedSeq = this.appendFeed(sessionId, patch);
      return { snapshot: this.queueSnapshot(sessionId), patch, feedSeq };
    }).immediate();
  }

  retryQueuePreparation(expected: QueuedInput): { patch: FeedPatch; feedSeq: number } {
    return this.db.transaction(() => {
      this.journal.retryPreparation(expected);
      const patch = { queueRevision: Date.now() };
      return { patch, feedSeq: this.appendFeed(expected.sessionId, patch) };
    }).immediate();
  }

  // ---------- commands ----------
  getCommandResult(clientCommandId: string): { op: string; result: unknown } | undefined {
    const row = this.db
      .prepare('SELECT op, result FROM commands WHERE client_command_id = ?')
      .get(clientCommandId) as { op: string; result: string } | undefined;
    return row === undefined ? undefined : { op: row.op, result: JSON.parse(row.result) as unknown };
  }

  recordCommand(clientCommandId: string, op: string, result: unknown): void {
    this.db
      .prepare('INSERT OR REPLACE INTO commands (client_command_id, op, result, at) VALUES (?, ?, ?, ?)')
      .run(clientCommandId, op, JSON.stringify(result), new Date().toISOString());
  }

  pruneCommands(olderThanDays = 7): void {
    const cutoff = new Date(Date.now() - olderThanDays * 86_400_000).toISOString();
    this.db.prepare('DELETE FROM commands WHERE at < ?').run(cutoff);
  }

  /** 该 approvalId 是否已经被决策过（用于 approve 幂等与 already-resolved） */
  hasApprovalResolved(sessionId: string, approvalId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 AS hit FROM events
         WHERE session_id = ? AND kind = 'approval.resolved'
           AND json_extract(data, '$.approvalId') = ? LIMIT 1`,
      )
      .get(sessionId, approvalId) as { hit: number } | undefined;
    return row !== undefined;
  }

  // ---------- drafts ----------
  getDraft(sessionId: string): DraftDto {
    const row = this.db.prepare('SELECT text, file_ids, content_parts, revision, updated_at FROM drafts WHERE session_id = ?').get(sessionId) as
      | { text: string; file_ids: string; content_parts: string | null; revision: number; updated_at: string }
      | undefined;
    if (row === undefined) return { text: '', fileIds: [], updatedAt: new Date(0).toISOString(), revision: 0 };
    return { text: row.text, fileIds: JSON.parse(row.file_ids) as string[], updatedAt: row.updated_at, revision: row.revision, ...(row.content_parts === null ? {} : { contentParts: JSON.parse(row.content_parts) as InputContent }) };
  }

  setDraft(sessionId: string, text: string, fileIds: string[], options: { expectedRevision?: number; contentParts?: InputContent } = {}): DraftDto {
    return measureSqlite('setDraft', () => this.db.transaction(() => {
      const previous = this.getDraft(sessionId);
      if (options.expectedRevision !== undefined && previous.revision !== options.expectedRevision) throw Object.assign(new Error('草稿已被另一端修改，请重新读取后合并'), { statusCode: 409, code: 'draft-conflict', revision: previous.revision });
      const at = new Date().toISOString(); const revision = previous.revision + 1;
      this.saveDraft.run(sessionId, text, JSON.stringify(fileIds), options.contentParts === undefined ? null : JSON.stringify(options.contentParts), revision, at);
      return { text, fileIds, updatedAt: at, revision, ...(options.contentParts === undefined ? {} : { contentParts: options.contentParts }) };
    }).immediate());
  }

  // ---------- files ----------
  insertFile(input: { id: string; sha256: string; name: string; mime: string; size: number }): FileDto {
    const at = new Date().toISOString();
    this.db
      .prepare('INSERT INTO files (id, sha256, name, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(input.id, input.sha256, input.name, input.mime, input.size, at);
    return { ...input, createdAt: at };
  }

  getFile(id: string): FileDto | undefined {
    const row = this.db.prepare('SELECT * FROM files WHERE id = ?').get(id) as FileRow | undefined;
    if (row === undefined) return undefined;
    return { id: row.id, sha256: row.sha256, name: row.name, mime: row.mime, size: row.size, createdAt: row.created_at };
  }

  getFileBySha(sha256: string): FileDto | undefined {
    const row = this.db.prepare('SELECT * FROM files WHERE sha256 = ? ORDER BY created_at, id LIMIT 1').get(sha256) as FileRow | undefined;
    if (row === undefined) return undefined;
    return { id: row.id, sha256: row.sha256, name: row.name, mime: row.mime, size: row.size, createdAt: row.created_at };
  }

  getFileByMetadata(sha256: string, name: string, mime: string): FileDto | undefined {
    const row = this.db.prepare('SELECT id FROM files WHERE sha256 = ? AND name = ? AND mime = ? ORDER BY created_at, id LIMIT 1').get(sha256, name, mime) as { id: string } | undefined;
    return row === undefined ? undefined : this.getFile(row.id);
  }

  // ---------- uploads ----------
  grantFile(sessionId: string, fileId: string, source: 'upload' | 'user-attach'): void {
    this.db.prepare('INSERT OR IGNORE INTO file_session_grants (session_id, file_id, source, created_at) VALUES (?, ?, ?, ?)').run(sessionId, fileId, source, new Date().toISOString());
  }

  hasFileGrant(sessionId: string, fileId: string): boolean {
    return this.db.prepare('SELECT 1 FROM file_session_grants WHERE session_id = ? AND file_id = ?').get(sessionId, fileId) !== undefined;
  }

  createUpload(input: { id: string; sha256: string; name: string; mime: string; size: number; sessionId?: string }): void {
    this.db
      .prepare('INSERT INTO uploads (id, sha256, name, mime, size, received, created_at, session_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(input.id, input.sha256, input.name, input.mime, input.size, '[]', new Date().toISOString(), input.sessionId ?? null);
  }

  getUpload(id: string): (UploadRow & { receivedList: number[] }) | undefined {
    const row = this.db.prepare('SELECT * FROM uploads WHERE id = ?').get(id) as UploadRow | undefined;
    return row === undefined ? undefined : { ...row, receivedList: JSON.parse(row.received) as number[] };
  }

  listUploads(): (UploadRow & { receivedList: number[] })[] {
    return (this.db.prepare('SELECT * FROM uploads').all() as UploadRow[]).map(row => ({ ...row, receivedList: JSON.parse(row.received) as number[] }));
  }

  fileStorageUsage(): { stored: number; pending: number } {
    return { stored: (this.db.prepare('SELECT COALESCE(SUM(size), 0) AS bytes FROM (SELECT MAX(size) AS size FROM files GROUP BY sha256)').get() as { bytes: number }).bytes,
      pending: (this.db.prepare('SELECT COALESCE(SUM(size), 0) AS bytes FROM uploads').get() as { bytes: number }).bytes };
  }

  saveCapabilitySnapshot(scope: string, revision: string, data: unknown): void {
    this.db.prepare('INSERT INTO capability_snapshots (scope, revision, data, at) VALUES (?, ?, ?, ?) ON CONFLICT(scope) DO UPDATE SET revision = excluded.revision, data = excluded.data, at = excluded.at')
      .run(scope, revision, JSON.stringify(data), new Date().toISOString());
  }

  setUploadReceived(id: string, received: number[]): void {
    this.db.prepare('UPDATE uploads SET received = ? WHERE id = ?').run(JSON.stringify(received), id);
  }

  deleteUpload(id: string): void {
    this.db.prepare('DELETE FROM uploads WHERE id = ?').run(id);
  }
}

import type { NativeJobOutput } from '@webdcc/protocol';
import type { NativeSessionDirectory, NativeSessionPreview } from '@webdcc/protocol';
import type { NativeThreadAttachmentPage } from '@webdcc/protocol';
import type { NativeAccountView } from '@webdcc/protocol';
import type { NativeTerminalDirectory } from '@webdcc/protocol';
import type { AccessModeOption } from '@webdcc/protocol';
import { randomUuid } from './uuid.js';
/** REST 客户端（同源，Cookie 认证） */
import type {
  NativeRecoveryCapabilities,
  BrowseResponse,
  SlashCommandCatalog,
  SlashControlRequest,
  ProviderDto,
  Command,
  DraftDto,
  EventsPageResponse,
  FsListResponse,
  FsReadResponse,
  MetaResponse,
  SessionDetailResponse,
  SessionReferenceIdentity,
  SessionReferenceResponse,
  SessionReferenceLink,
  MessagePins,
  FilePreview,
  SessionUsageResponse,
  SessionResources,
  SessionNativeResourceSnapshot,
  InteractionKind,
  InteractionEventResponse,
  PendingApprovalsResponse,
  WorkspaceDto,
  WorkspaceFileSaveRequest,
  WatchdogSettings,
  WatchdogView,
  CapabilitySnapshot,
  QueueSnapshot,
  DshSettingsView,
  ArtifactFormState,
  ArtifactSubmission,
  ArtifactValues,
  ArtifactFileObservation,
  SessionArtifact,
  SessionBrowserPage,
  ExtensionSettings,
  ExtensionPreferences,
  DshProviderUpdate,
  DshProviderSetup,
  DshProviderSetupResult,
  DshCredentialUpdate,
  DshDefaultModelUpdate,
  DshSettingsPreview,
  NativeTerminalResultsResponse,
  NativeEnvelopeSummary,
  NativeEnvelopeDetail,
  NativeOwnerDto,
  StoredEvent,
  ReconciliationView,
  NativeControlSnapshot,
  NativeSessionSearchResult,
  NativeActionRequest,
  NativeActionResponse,
  DshSubagentInputRequest,
  NativeActionReceipt,
  CodexSubagentPreferences,
  CodexSubagentSettings,
  InputContent,
  InputSkillCatalog,
  ModelOption,
  CodexInputModeCatalog,
  DshSubagentCatalog,
  DshSubagentHistory,
  DshSubagentHistoryOptions,
  ClaudeConfigurationRecovery,
  DshApprovalRecoveryView,
  DshQuestionRecoveryView,
} from '@webdcc/protocol';

export interface SystemMetrics {
  at: string;
  cpu: { usagePercent: number; load1: number; processPercent: number };
  memory: { totalBytes: number; usedBytes: number; availableBytes: number; usedPercent: number; processRssBytes: number };
  network: { rxBytes: number; txBytes: number; rxBytesPerSec: number; txBytesPerSec: number };
  disk: { totalBytes: number; usedBytes: number; availableBytes: number; usedPercent: number };
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    credentials: 'same-origin',
    ...init,
    headers: { ...(init?.body === undefined ? {} : { 'content-type': 'application/json' }), ...(init?.headers ?? {}) },
  });
  if (!response.ok) {
    const text = await response.text();
    const message = responseErrorMessage(text, response.statusText);
    throw Object.assign(new Error(`${response.status} ${message}`), { status: response.status });
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

function responseErrorMessage(body: string, statusText: string): string {
  const fallback = statusText.trim() || 'Request failed';
  if (body.trim() === '') return fallback;
  let value: unknown;
  try { value = JSON.parse(body) as unknown; }
  catch { return body.trim().slice(0, 200); }
  const messageFrom = (candidate: unknown, depth = 0): string | undefined => {
    if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
    if (depth > 3 || candidate === null || typeof candidate !== 'object') return undefined;
    if (Array.isArray(candidate)) {
      const messages = candidate.map(item => messageFrom(item, depth + 1)).filter((item): item is string => item !== undefined);
      return messages.length === 0 ? undefined : messages.join('; ');
    }
    const record = candidate as Record<string, unknown>;
    for (const key of ['message', 'error_description', 'error', 'detail', 'details', 'msg', 'errors']) {
      const entry = record[key];
      if (typeof entry === 'string' && entry.trim() !== '') return entry.trim();
      const nested = messageFrom(entry, depth + 1);
      if (nested !== undefined) return nested;
    }
    return undefined;
  };
  return messageFrom(value)?.slice(0, 200) ?? fallback;
}

export const api = {
  filePreview: (id: string, signal?: AbortSignal) => request<FilePreview>(`/api/files/${encodeURIComponent(id)}/preview`, { signal }),
  previewUploadedHtml: (id: string, external = false) => request<{ url: string; expiresAt: number }>(`/api/files/${encodeURIComponent(id)}/html-preview`, { method: 'POST', body: JSON.stringify({ external }) }),
  extensions: (scope: string) => request<ExtensionSettings>(`/api/extensions?${new URLSearchParams({ scope })}`),
  saveExtensions: (scope: string, revision: string, preferences: ExtensionPreferences) => request<ExtensionSettings>('/api/extensions', { method: 'PUT', body: JSON.stringify({ scope, revision, preferences }) }),
  sessionArtifacts: (sessionId: string, q = '', cursor?: string, signal?: AbortSignal) => request<SessionBrowserPage<SessionArtifact>>(`/api/sessions/${encodeURIComponent(sessionId)}/artifacts?${new URLSearchParams({ q, ...(cursor ? { cursor } : {}) })}`, { signal }),
  artifactFile: (id: string, seq: number, path: string, signal?: AbortSignal) => request<ArtifactFileObservation>(`/api/sessions/${encodeURIComponent(id)}/artifact-file?${new URLSearchParams({ seq: String(seq), path })}`, { signal }),
  continueArtifactFile: (id: string, seq: number, path: string, version: string, signal?: AbortSignal) => request<{ text: string }>(`/api/sessions/${encodeURIComponent(id)}/artifact-file/continue`, { method: 'POST', body: JSON.stringify({ seq, path, version }), signal }),
  artifactSkill: () => request<{ text: string }>('/api/artifact-skill'),
  sessionResources: (sessionId: string) => request<SessionResources>(`/api/sessions/${encodeURIComponent(sessionId)}/resources`),
  sessionNativeResources: (sessionId: string) => request<SessionNativeResourceSnapshot>(`/api/sessions/${encodeURIComponent(sessionId)}/resources/native`),
  artifact: (sessionId: string, seq: number, offset: number, before?: ArtifactSubmission) =>
    request<ArtifactFormState>(`/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${seq}/${offset}${before === undefined ? '' : `?${new URLSearchParams({ before: before.submittedAt, beforeId: before.id })}`}`),
  submitArtifact: (sessionId: string, seq: number, offset: number, input: { id: string; values: ArtifactValues }) =>
    request<ArtifactSubmission>(`/api/sessions/${encodeURIComponent(sessionId)}/artifacts/${seq}/${offset}/submissions`, { method: 'POST', body: JSON.stringify(input) }),
  sessionReferenceIdentity: (id: string) => request<SessionReferenceIdentity>(`/api/sessions/${encodeURIComponent(id)}/reference`),
  prepareSessionReference: (id: string) => request<SessionReferenceResponse>(`/api/sessions/${encodeURIComponent(id)}/reference`, { method: 'POST', body: '{}' }),
  copySessionReference: (id: string) => request<SessionReferenceLink>(`/api/sessions/${encodeURIComponent(id)}/reference/link`, { method: 'POST', body: '{}' }),
  messagePins: (id: string, signal?: AbortSignal) => request<MessagePins>(`/api/sessions/${encodeURIComponent(id)}/pins`, { signal }),
  setMessagePin: (id: string, seq: number, pinned: boolean) => request<MessagePins>(`/api/sessions/${encodeURIComponent(id)}/pins/${seq}`, { method: pinned ? 'PUT' : 'DELETE' }),
  sessionUsage: (id: string, signal: AbortSignal) => request<SessionUsageResponse>(`/api/sessions/${encodeURIComponent(id)}/usage`, { signal }),
  nativeTerminalResults: (sessionId: string, signal?: AbortSignal): Promise<NativeTerminalResultsResponse> => request(`/api/sessions/${encodeURIComponent(sessionId)}/native-terminal-results`, { signal }),
  inputModes: (sessionId?: string): Promise<CodexInputModeCatalog> => request(`/api/agents/codex/input-modes${sessionId === undefined ? '' : `?sessionId=${encodeURIComponent(sessionId)}`}`),
  nativeDshSurface: () => request<{ status: string; writable: boolean }>('/api/dsh/native-surface'),
  openNativeDshSurface: (sessionId: string) => request<{ actionUrl: string; ticket: string; expiresAt: string }>('/api/dsh/native-surface/open', { method: 'POST', body: JSON.stringify({ sessionId }) }),
  downloadDshSessionLog: async (sessionId: string, commandId: string): Promise<{ blob: Blob; filename: string }> => {
    const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/dsh-export?commandId=${encodeURIComponent(commandId)}`, { credentials: 'same-origin' });
    if (!response.ok) throw new Error(`会话下载失败：${response.status} ${(await response.text()).slice(0, 200)}`);
    if (response.headers.get('content-type')?.split(';')[0] !== 'application/zip') throw new Error('原生导出没有返回 ZIP 文件');
    const filename = /filename="([^"]+)"/u.exec(response.headers.get('content-disposition') ?? '')?.[1] ?? 'dsh-session.zip';
    return { blob: await response.blob(), filename };
  },
  dshHistorySearch: (query: string) => request<NativeSessionSearchResult>('/api/dsh/history-search', { method: 'POST', body: JSON.stringify({ query }) }),
  dshAccountView: (locale: string, timezoneOffsetSeconds: number) => request<NativeAccountView>('/api/dsh/account-view', { method: 'POST', body: JSON.stringify({ locale, timezoneOffsetSeconds }) }),
  nativeControls: (sessionId: string, catalog = false) => request<NativeControlSnapshot>(`/api/sessions/${encodeURIComponent(sessionId)}/native${catalog ? '?catalog=1' : ''}`),
  refreshPermissions: (sessionId: string) => request<unknown>(`/api/sessions/${encodeURIComponent(sessionId)}/native/permissions/refresh`, { method: 'POST', body: '{}' }),
  codexSubagentSettings: (sessionId: string) => request<CodexSubagentSettings>(`/api/sessions/${encodeURIComponent(sessionId)}/native/subagent-models`),
  setCodexSubagentSettings: (sessionId: string, revision: string, preferences: CodexSubagentPreferences) => request<CodexSubagentSettings>(`/api/sessions/${encodeURIComponent(sessionId)}/native/subagent-models`, { method: 'PUT', body: JSON.stringify({ revision, preferences }) }),
  readableContinuation: (sessionId: string, value: NativeActionRequest) => request<NativeActionResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/native/readable-continuation`, { method: 'POST', body: JSON.stringify(value) }),
  inputSkills: (agent: string, workspaceId: string, sessionId?: string) => {
    const query = new URLSearchParams({ workspaceId, ...(sessionId === undefined ? {} : { sessionId }) });
    return request<InputSkillCatalog>(`/api/agents/${encodeURIComponent(agent)}/input-skills?${query}`);
  },
  claudeConfiguration: (sessionId: string) => request<ClaudeConfigurationRecovery>(`/api/sessions/${encodeURIComponent(sessionId)}/native/claude-configuration`),
  connectNativeControls: (sessionId: string, commandId: string) => request<NativeActionResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/native/connect`, { method: 'POST', body: JSON.stringify({ commandId, action: { type: 'connect' } }) }),
  nativeAction: (sessionId: string, value: NativeActionRequest) => request<NativeActionResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/native/actions`, { method: 'POST', body: JSON.stringify(value) }),
  nativeActionReceipt: (sessionId: string, commandId: string) => request<NativeActionReceipt>(`/api/sessions/${encodeURIComponent(sessionId)}/native/actions/${encodeURIComponent(commandId)}`),
  nativeJobOutput: (sessionId: string, jobId: string, hostFingerprint: string, from?: number) => request<NativeJobOutput>(`/api/sessions/${encodeURIComponent(sessionId)}/native/jobs/${encodeURIComponent(jobId)}/output?${new URLSearchParams({ hostFingerprint, ...(from === undefined ? {} : { from: String(from) }) })}`),
  nativeThreadAttachments: (sessionId: string, cursor?: string) => request<NativeThreadAttachmentPage>(`/api/sessions/${encodeURIComponent(sessionId)}/native/attachments${cursor === undefined ? '' : `?${new URLSearchParams({ cursor })}`}`),
  nativeRetainedTerminals: (sessionId: string) => request<NativeTerminalDirectory>(`/api/sessions/${encodeURIComponent(sessionId)}/native/terminals`),
  nativeHistory: (sessionId: string, options: { cursor?: string; offset?: number } = {}) => {
    const query = new URLSearchParams({ limit: '50', ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
      ...(options.offset === undefined ? {} : { offset: String(options.offset) }) });
    return request<unknown>(`/api/sessions/${encodeURIComponent(sessionId)}/native/history?${query}`);
  },
  nativeEvents: (sessionId?: string, after = 0) => request<{ records: NativeEnvelopeSummary[]; next: number; projectionVersion: number }>(`/api/native-events?after=${after}${sessionId ? `&sessionId=${encodeURIComponent(sessionId)}` : ''}`),
  nativeEvent: (id: number) => request<NativeEnvelopeDetail>(`/api/native-events/${id}`),
  eventEvidence: (sessionId: string, seq: number) => request<{ event: StoredEvent; envelope: NativeEnvelopeDetail | null }>(`/api/sessions/${encodeURIComponent(sessionId)}/events/${seq}/evidence`),
  runtime: (sessionId: string) => request<{ owner: NativeOwnerDto | null }>(`/api/sessions/${encodeURIComponent(sessionId)}/runtime`),
  reconciliation: (sessionId: string) => request<{ reconciliation: ReconciliationView | null; capabilities?: NativeRecoveryCapabilities }>(`/api/sessions/${encodeURIComponent(sessionId)}/reconciliation`),
  continueAfterLoss: (sessionId: string, revision: string) => request<{ sessionId: string; turnId: string; continued: true }>(`/api/sessions/${encodeURIComponent(sessionId)}/reconciliation/continue`, { method: 'POST', body: JSON.stringify({ revision }) }),
  reconcile: (sessionId: string) => request<ReconciliationView>(`/api/sessions/${encodeURIComponent(sessionId)}/reconciliation`, { method: 'POST', body: '{}' }),
  applyReconciliation: (sessionId: string, revision: string) => request<ReconciliationView>(`/api/sessions/${encodeURIComponent(sessionId)}/reconciliation/apply`, { method: 'POST', body: JSON.stringify({ revision }) }),
  dshPresets: () => request<{ presets: { id: string; name?: string; description?: string; isDefault: boolean; broken?: string }[] }>('/api/dsh/presets'),
  queue: (sessionId: string) => request<QueueSnapshot>(`/api/sessions/${encodeURIComponent(sessionId)}/queue`),
  recallQueuedInput: (sessionId: string, commandId: string) => request<{ accepted: true }>(`/api/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(commandId)}/recall`, { method: 'POST' }),
  reorderQueue: (sessionId: string, commandIds: string[], expectedRevision: string) => request<QueueSnapshot>(`/api/sessions/${encodeURIComponent(sessionId)}/queue`,
    { method: 'PATCH', body: JSON.stringify({ commandIds, expectedRevision }) }),
  cancelQueued: (sessionId: string, commandId: string) => request<void>(`/api/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(commandId)}`, { method: 'DELETE' }),
  capabilities: (workspaceId?: string, sessionId?: string) => request<CapabilitySnapshot>(`/api/capabilities?${new URLSearchParams({ ...(workspaceId === undefined ? {} : { workspaceId }), ...(sessionId === undefined ? {} : { sessionId }) })}`),
  watchdog: () => request<WatchdogView>('/api/watchdog'),
  updateWatchdog: (settings: Partial<WatchdogSettings>) => request<WatchdogView>('/api/watchdog', { method: 'PATCH', body: JSON.stringify(settings) }),
  cancelWatchdog: (id: string) => request<WatchdogView>(`/api/watchdog/sessions/${encodeURIComponent(id)}/cancel`, { method: 'POST', body: '{}' }),
  meta: () => request<MetaResponse>('/api/meta'),
  systemMetrics: () => request<SystemMetrics>('/api/system/metrics'),
  nativeSessionDirectory: (workspaceId: string, agent: string, offset = 0, query = '', cursor?: string) => request<NativeSessionDirectory>(`/api/workspaces/${encodeURIComponent(workspaceId)}/native-directory/${encodeURIComponent(agent)}`, { method: 'POST', body: JSON.stringify({ offset, query, cursor }) }),
  nativeSessionPreview: (workspaceId: string, agent: string, nativeId: string, offset: number, revision: string, profileFingerprint: string, cursor?: string) => request<NativeSessionPreview>(`/api/workspaces/${encodeURIComponent(workspaceId)}/native-directory/${encodeURIComponent(agent)}/preview`,
    { method: 'POST', body: JSON.stringify({ nativeId, offset, revision, profileFingerprint, cursor }) }),
  workspaceAccessModes: (workspaceId: string, agent: string) => request<{ modes: AccessModeOption[] }>(`/api/workspaces/${encodeURIComponent(workspaceId)}/access-modes/${encodeURIComponent(agent)}`),
  workspaces: () => request<WorkspaceDto[]>('/api/workspaces'),
  archiveWorkspace: (id: string, archived: boolean) => request<WorkspaceDto>(`/api/workspaces/${encodeURIComponent(id)}`,
    { method: 'PATCH', body: JSON.stringify({ archived }) }),
  removeWorkspace: (id: string) => request<void>(`/api/workspaces/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  createWorkspace: (input: { name: string; path: string }) =>
    request<WorkspaceDto>('/api/workspaces', { method: 'POST', body: JSON.stringify(input) }),
  browse: (path?: string) =>
    request<BrowseResponse>(`/api/fs/browse${path === undefined ? '' : `?path=${encodeURIComponent(path)}`}`),
  createDirectory: (parent: string, name: string) => request<{ path: string }>('/api/fs/mkdir', { method: 'POST', body: JSON.stringify({ parent, name }) }),
  fs: (workspaceId: string, path: string, signal?: AbortSignal) =>
    request<FsListResponse | FsReadResponse>(`/api/workspaces/${workspaceId}/fs?path=${encodeURIComponent(path)}`, { signal }),
  createWorkspaceEntry: (workspaceId: string, input: { path: string; kind: 'file' | 'dir'; content?: string }) =>
    request<{ path: string; kind: 'file' | 'dir' }>(`/api/workspaces/${workspaceId}/fs`, { method: 'POST', body: JSON.stringify(input) }),
  saveWorkspaceFile: (workspaceId: string, input: WorkspaceFileSaveRequest) =>
    request<FsReadResponse>(`/api/workspaces/${workspaceId}/fs`, { method: 'PUT', body: JSON.stringify(input) }),
  rawUrl: (workspaceId: string, path: string) =>
    `/api/workspaces/${workspaceId}/raw?path=${encodeURIComponent(path)}`,
  copyAttachmentToWorkspace: (workspaceId: string, fileId: string) => request<{ path: string; fileId: string }>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/attach`, { method: 'POST', body: JSON.stringify({ fileId }) }),
  previewWorkspaceFile: (workspaceId: string, path: string, content?: string, external = false) => request<{ url: string; expiresAt: number }>(
    `/api/workspaces/${encodeURIComponent(workspaceId)}/preview`, { method: 'POST', body: JSON.stringify({ path, external, ...(content === undefined ? {} : { content }) }) }),
  feed: (after: number) => request<{ entries: { feedSeq: number; sessionId: string; patch: Record<string, unknown> }[] }>(`/api/feed?after=${after}`),
  session: (id: string, signal?: AbortSignal) => request<SessionDetailResponse>(`/api/sessions/${encodeURIComponent(id)}`, { signal }),
  turnInputs: (id: string, turnId: string, signal?: AbortSignal) => request<{ turnId: string; throughSeq: number; events: StoredEvent[] }>(`/api/sessions/${encodeURIComponent(id)}/turn-inputs?turnId=${encodeURIComponent(turnId)}`, { signal }),
  pendingApprovals: (sessionId: string, after?: string) => request<PendingApprovalsResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/pending-approvals${after === undefined ? '' : `?${new URLSearchParams({ after })}`}`),
  interaction: (sessionId: string, kind: InteractionKind, id: string) => request<InteractionEventResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/interactions/${kind}?${new URLSearchParams({ interactionId: id })}`),
  dshApprovalRecovery: (sessionId: string, approvalId: string) => request<DshApprovalRecoveryView>(`/api/sessions/${encodeURIComponent(sessionId)}/dsh/approval-recovery?${new URLSearchParams({ approvalId })}`),
  dshQuestionRecovery: (sessionId: string, questionId: string) => request<DshQuestionRecoveryView>(`/api/sessions/${encodeURIComponent(sessionId)}/dsh/question-recovery?${new URLSearchParams({ questionId })}`),
  events: (id: string, params: { before?: number; after?: number; limit?: number }, signal?: AbortSignal) => {
    const search = new URLSearchParams();
    if (params.before !== undefined) search.set('before', String(params.before));
    if (params.after !== undefined) search.set('after', String(params.after));
    search.set('limit', String(params.limit ?? 200));
    return request<EventsPageResponse>(`/api/sessions/${encodeURIComponent(id)}/events?${search.toString()}`, { signal });
  },
  exportUrl: (id: string) => `/api/sessions/${id}/export`,
  draft: (id: string) => request<DraftDto>(`/api/sessions/${id}/draft`),
  saveDraft: (id: string, text: string, fileIds: string[]) =>
    request<DraftDto>(`/api/sessions/${id}/draft`, { method: 'PUT', body: JSON.stringify({ text, fileIds }) }),
  saveInputDraft: (id: string, text: string, contentParts: InputContent, expectedRevision: number) =>
    request<DraftDto>(`/api/sessions/${id}/draft`, { method: 'PUT', body: JSON.stringify({ text, contentParts, expectedRevision,
      fileIds: contentParts.parts.flatMap(part => part.type === 'image' || part.type === 'file' || part.type === 'audio' ? [part.fileId] : []) }) }),
  grantAttachment: (id: string, fileId: string) => request<void>(`/api/sessions/${id}/attachments`, { method: 'POST', body: JSON.stringify({ fileId }) }),
  retryQueuedInput: (id: string, commandId: string) => request<void>(`/api/sessions/${id}/queue/${encodeURIComponent(commandId)}/retry`, { method: 'POST' }),
  providers: () => request<ProviderDto[]>('/api/providers'),
  slashCommands: (sessionId: string) =>
    request<SlashCommandCatalog>(`/api/sessions/${sessionId}/slash-commands`),
  previewSlashCommands: (agent: string, workspaceId?: string) => request<SlashCommandCatalog>(`/api/agents/${encodeURIComponent(agent)}/slash-commands${workspaceId === undefined ? '' : `?workspaceId=${encodeURIComponent(workspaceId)}`}`),
  slashControl: (sessionId: string, input: SlashControlRequest) => request<NativeActionResponse>(`/api/sessions/${sessionId}/slash-commands`, { method: 'POST', body: JSON.stringify(input) }),
  slashControlResult: (sessionId: string, commandId: string) => request<NativeActionResponse>(`/api/sessions/${sessionId}/slash-commands/${encodeURIComponent(commandId)}`),
  sendSubagent: (sessionId: string, childSessionId: string, text: string, options: Omit<DshSubagentInputRequest, 'text'> = { commandId: randomUuid(), delivery: 'queue', clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }) =>
    request<NativeActionResponse | { accepted: true }>(`/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(childSessionId)}/prompt`, { method: 'POST', body: JSON.stringify({ ...options, text }) }),
  subagentInputReceipt: (sessionId: string, childSessionId: string, commandId: string) =>
    request<NativeActionResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(childSessionId)}/prompts/${encodeURIComponent(commandId)}`),
  interruptSubagent: (sessionId: string, childSessionId: string, commandId = randomUuid()) =>
    request<NativeActionResponse | { accepted: true }>(`/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(childSessionId)}/interrupt`, { method: 'POST', body: JSON.stringify({ commandId }) }),
  subagents: (sessionId: string) => request<DshSubagentCatalog>(`/api/sessions/${encodeURIComponent(sessionId)}/subagents`),
  subagentHistory: (sessionId: string, childSessionId: string, options: DshSubagentHistoryOptions) => {
    const query = new URLSearchParams({ limit: String(options.limit),
      ...(options.throughSeq === undefined ? {} : { throughSeq: String(options.throughSeq) }),
      ...(options.beforeSeq === undefined ? {} : { beforeSeq: String(options.beforeSeq) }),
      ...(options.includeActive === undefined ? {} : { includeActive: String(options.includeActive) }) });
    return request<DshSubagentHistory>(`/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(childSessionId)}/history?${query}`);
  },
  models: async (agent: string, providerId: string | null): Promise<string[]> => {
    const query = `agent=${encodeURIComponent(agent)}${providerId === null ? '' : `&providerId=${encodeURIComponent(providerId)}`}`;
    const result = await request<{ models: string[] }>(`/api/models?${query}`);
    return result.models;
  },
  modelOptions: async (agent: string, providerId: string | null): Promise<ModelOption[]> => {
    const query = `agent=${encodeURIComponent(agent)}${providerId === null ? '' : `&providerId=${encodeURIComponent(providerId)}`}`;
    const result = await request<{ options?: ModelOption[] }>(`/api/models?${query}`);
    return result.options ?? [];
  },
  createProvider: (input: {
    name: string;
    baseUrl: string;
    protocols: string[];
    endpoints?: Record<string, string>;
    models: string[];
    modelDetails?: ProviderDto['modelDetails'];
    apiKey?: string;
    codexCatalogPath?: string;
    claudeSonnetModel?: string;
  }) => request<ProviderDto>('/api/providers', { method: 'POST', body: JSON.stringify(input) }),
  configGuide: () => request<{
    skillName: string;
    dataDir: string;
    configFiles: { role: string; path: string; writableVia: string }[];
    agentAdaptations: { agent: string; protocol: string; nativeConfig: string; extraFields: string[]; skillDelivery?: string }[];
    apiEndpoints: { method: string; path: string; description: string }[];
    skillMarkdown: string;
  }>('/api/config/guide'),
  updateProvider: (id: string, patch: Record<string, unknown>) =>
    request<ProviderDto>(`/api/providers/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  providerLocalChange: (id: string, action: 'update' | 'ignore') => request<ProviderDto>(`/api/providers/${id}/local-change`, { method: 'POST', body: JSON.stringify({ action }) }),
  providerScan: () => request<{ imported: number; skipped: number }>('/api/providers/scan', { method: 'POST', body: '{}' }),
  providerRestore: () => request<{ imported: number; skipped: number }>('/api/providers/restore-ignored', { method: 'POST', body: '{}' }),
  deleteProvider: (id: string) => request<void>(`/api/providers/${id}`, { method: 'DELETE' }),
  dshStatus: () => request<{ mode: string; url: string | null; connected: boolean; version?: string }>('/api/dsh'),
  dshConnect: (link: string) => request<{ ok: boolean; url: string }>('/api/dsh/connect', { method: 'POST', body: JSON.stringify({ link }) }),
  dshDisconnect: () => request<{ ok: boolean }>('/api/dsh', { method: 'DELETE' }),
  dshProvider: (providerKey?: string) => request<DshSettingsView>(`/api/dsh/provider${providerKey === undefined ? '' : `?${new URLSearchParams({ providerKey })}`}`),
  setupDshProvider: (input: DshProviderSetup) => request<DshProviderSetupResult>('/api/dsh/provider/setup', { method: 'POST', body: JSON.stringify(input) }),
  updateDshCredential: (input: DshCredentialUpdate) => request<{ apiKeyEnv: string; configured: boolean }>('/api/dsh/provider/credential', { method: 'PATCH', body: JSON.stringify(input) }),
  previewDshProvider: (input: DshProviderUpdate) => request<DshSettingsPreview>('/api/dsh/provider/preview', { method: 'POST', body: JSON.stringify(input) }),
  updateDshProvider: (input: DshProviderUpdate) => request<DshSettingsView>('/api/dsh/provider', { method: 'PATCH', body: JSON.stringify(input) }),
  previewDshDefault: (input: DshDefaultModelUpdate) => request<DshSettingsPreview>('/api/dsh/default-model/preview', { method: 'POST', body: JSON.stringify(input) }),
  updateDshDefault: (input: DshDefaultModelUpdate) => request<DshSettingsView>('/api/dsh/default-model', { method: 'PATCH', body: JSON.stringify(input) }),
  command: (command: Command) =>
    request<{ ok: boolean; value?: unknown; error?: string; code?: string }>('/api/commands', {
      method: 'POST',
      body: JSON.stringify({ command }),
    }),
};

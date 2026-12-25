/** REST DTO（SPEC 11.1） */
import type { EventData, EventKind, StoredEvent, ConversationState } from './events.js';
import type { AgentId, ProbeResult, ModelOption } from './adapter.js';
import type { RuntimeIdentity } from './runtime.js';
import type { BuildManifest } from './build.js';
import type { AccessModeOption, PermissionState } from './permissions.js';
import type { InputContent } from './input.js';
import type { HotObservation, HotRecovery } from './hot-recovery.js';
import type { CompletedRecovery, RecoveredCompletion } from './completed-recovery.js';

export interface AgentMeta extends ProbeResult {
  adapterKind?: 'real' | 'fake';
  accessModes?: AccessModeOption[];
  models?: ModelOption[];
}

export interface MetaResponse {
  version: string;
  commit: string;
  builtAt: string;
  agents: Record<string, AgentMeta>;
  /** 服务进程是否以 root 运行：root 下 Claude 不能用 bypassPermissions（MODE-claude-01） */
  runningAsRoot?: boolean;
  build?: BuildManifest;
}

export interface WorkspaceDto {
  id: string;
  name: string;
  path: string;
  createdAt: string;
  /** WebDCC organization only; native sessions and project files are retained. */
  archived?: boolean;
  sessionCount?: number;
}

/** A copied reference identifies a source conversation without resuming it. */
export interface SessionReferenceIdentity {
  sessionId: string;
  agent: string;
  nativeId?: string;
  title: string;
  workspace: WorkspaceDto;
}

export interface SessionReferenceResponse extends SessionReferenceIdentity {
  /** A checked snapshot in the source workspace, readable with native file tools. */
  path: string;
  absolutePath: string;
  sha256: string;
  bytes: number;
  throughSeq: number;
  eventCount: number;
}

/** Small readable index; preparing the transcript never blocks copying it. */
export interface SessionReferenceLink extends SessionReferenceIdentity {
  id: string;
  indexPath: string;
  throughSeq: number;
}

export interface SessionDto {
  id: string;
  /** Explicit user open/input time, separate from native event activity. */
  lastUsedAt?: string;
  workspaceId: string;
  agent: string;
  nativeId?: string;
  conversation?: ConversationState;
  /** Native conversation history replacement; original Web evidence is retained. */
  historyProjection?: { revision: number; excludedTurnIds: string[] };
  title?: string;
  providerId?: string | null;
  model?: string;
  reasoningEffort?: string;
  accessMode?: string;
  permissions?: PermissionState;
  /** 原生分叉或接续会话的来源。 */
  parentId?: string;
  /** Manual handoffs are children; Watchdog recoveries stay at their source's level. */
  handoffKind?: 'manual' | 'watchdog' | 'native-fork';
  status: 'idle' | 'running' | 'waiting' | 'error';
  pinned: boolean;
  archived: boolean;
  lastSeq: number;
  createdAt: string;
  updatedAt: string;
}

export interface SnapshotItemDto {
  itemKey: string;
  kind: EventKind;
  data: EventData[EventKind];
  turnId?: string | null;
  observation?: HotObservation;
}

export interface SessionDetailResponse extends SessionDto {
  snapshot: SnapshotItemDto[];
  recovery?: HotRecovery;
  completed?: RecoveredCompletion[];
  completedRecovery?: CompletedRecovery;
}

/** Latest native request footprint, not cumulative billable session usage. */
/** Read-only configuration and exact-version native model metadata, not a token measurement. */
export interface SessionContextBudget {
  model: string;
  nativeVersion: string;
  modelWindowTokens: number;
  usableBudgetTokens: number;
  autoCompactTokens?: number;
  autoCompactScope?: 'total' | 'body_after_prefix';
  catalogSource: 'bundled-native' | 'native-cache' | 'configured-catalog';
  windowConfigured: boolean;
  compactionConfigured: boolean;
}

export interface SessionContextUsage {
  usedTokens?: number;
  capacityTokens?: number;
  /** Codex reports its usable budget; other Agents report their model window. */
  capacityKind?: 'usable-budget' | 'model-window';
  capacityStatus?: 'reported' | 'awaiting-result' | 'not-reported' | 'model-unmatched' | 'ambiguous-model';
  /** Accepted only while its model and usable budget agree with the native sample. */
  budget?: SessionContextBudget;
  model?: string;
  /** Sequence of the native sample (or boundary invalidating it). */
  observedSeq: number;
  state: 'sampled' | 'awaiting-usage';
}

export interface SessionUsageResponse {
  throughSeq: number;
  resetSeq: number;
  totalTokens?: number;
  partial: boolean;
  context?: SessionContextUsage;
}

/** Recorded session references; existence and use are separate claims. */
export interface SessionResource {
  id: string;
  name: string;
  path?: string;
  fileId?: string;
  mime?: string;
  size?: number;
  /** A native reference which is not necessarily a local file. */
  reference?: string;
  nativeId?: string;
  /** Child evidence is retained without claiming it entered parent context. */
  scope?: 'subagent';
  parentToolUseId?: string;
  seq: number;
  /** Position of the delivery link within its source reply. */
  offset?: number;
  source: 'attachment' | 'user-reference' | 'read' | 'change' | 'reply-link' | 'skill-selection' | 'skill-invocation' | 'memory-recall' | 'memory-citation' | 'mcp-call';
  status: 'running' | 'completed' | 'failed' | 'deleted' | 'unknown';
}
/** A recorded native catalog is availability evidence, not retained context. */
export interface NativeResourceInventory {
  total: number;
  complete: boolean;
  entries: { name: string; path?: string; status?: string; toolCount?: number }[];
}
export interface SessionResourceCatalog extends NativeResourceInventory {
  seq: number;
  nativeId?: string;
}
export interface SessionResourceContext {
  skills?: SessionResourceCatalog;
  mcp?: SessionResourceCatalog;
  memoryLocations: { name: string; reference: string; seq: number; nativeId?: string }[];
}
export interface SessionNativeResourceSnapshot {
  sessionId: string;
  nativeId: string | null;
  agent: AgentId;
  runtime: RuntimeIdentity;
  observedAt: string;
  skills?: NativeResourceInventory;
  mcp?: NativeResourceInventory;
}
export interface SessionResources {
  sessionId: string;
  throughSeq: number;
  resetSeq: number;
  inputs: SessionResource[];
  outputs: SessionResource[];
  memory: SessionResource[];
  skills: SessionResource[];
  mcp?: SessionResource[];
  totals: Record<'inputs' | 'outputs' | 'memory' | 'skills', number> & { mcp?: number };
  /** Optional for clients reading an older server. Absence never means zero loaded. */
  context?: SessionResourceContext;
}

export interface EventsPageResponse {
  events: StoredEvent[];
  hasMore: boolean;
}

export type InteractionKind = 'answer' | 'approve';
/** An actual persisted interaction event and its same-read-window event boundary. */
export interface SubmittedQuestionAnswer {
  commandId: string;
  selected: string[];
  custom?: string;
}
export interface InteractionEventResponse { event: StoredEvent | null; throughSeq: number; submittedAnswer?: SubmittedQuestionAnswer }
export interface PendingApprovalsResponse {
  sessionId: string;
  events: StoredEvent[];
  throughSeq: number;
  nextCursor?: string;
}

export interface FileDto {
  id: string;
  sha256: string;
  name: string;
  mime: string;
  size: number;
  createdAt: string;
}

export interface FilePreview {
  file: FileDto;
  kind: 'image' | 'pdf' | 'html' | 'markdown' | 'mermaid' | 'text' | 'unsupported';
  content?: string;
  truncated: boolean;
  reason?: string;
}

export interface UploadInitResponse {
  uploadId: string;
  chunkSize: number;
  received: number[];
}

export interface UploadStatusResponse {
  uploadId: string;
  received: number[];
  size: number;
}

export interface UploadCompleteResponse {
  fileId: string;
  url: string;
}

export interface DraftDto {
  text: string;
  fileIds: string[];
  updatedAt: string;
  revision: number;
  contentParts?: InputContent;
}

export interface ProviderEndpointMap {
  'gemini-api'?: string;
  'openai-responses'?: string;
  'anthropic-messages'?: string;
}

export interface ProviderDto {
  id: string;
  name: string;
  baseUrl: string;
  /** manual / codex-config / claude-settings / dsh / paste */
  source?: string;
  sourceKey?: string;
  /** Last successfully observed native default, independent of saved user choices. */
  nativeDefault?: boolean;
  nativeDefaults?: Record<string, string>;
  nativeDefaultModel?: string;
  localChange?: { status: 'changed' | 'ignored'; replacementId: string };
  endpoints?: ProviderEndpointMap;
  protocols: string[];
  models: string[];
  /** 模型的展示信息；models 保留为 ID 列表以兼容旧客户端。 */
  modelDetails?: { id: string; name: string; reasoningEfforts?: string[] }[];
  codexCatalogPath?: string;
  /** Optional native Sonnet alias mapping. Does not choose a subagent model. */
  claudeSonnetModel?: string;
  hasKey: boolean;
  /** Key 后 4 位（永不返回原文） */
  keyHint?: string;
  /** 缺 Key 等原因（例如"缺少 Key（本机配置读取环境变量 X）"） */
  note?: string;
  createdAt: string;
}

export interface BrowseEntry {
  name: string;
  path: string;
  hidden: boolean;
}

export interface BrowseResponse {
  path: string;
  home: string;
  crumbs: { name: string; path: string }[];
  entries: BrowseEntry[];
}

export interface WorkspaceEntryCreateRequest {
  path: string;
  kind: 'file' | 'dir';
  content?: string;
}

export interface FsListResponse {
  path: string;
  entries: { name: string; path: string; type: 'file' | 'dir'; size?: number }[];
}

export interface FsReadResponse {
  path: string;
  content: string;
  truncated: boolean;
  editable?: boolean;
  readOnlyReason?: string;
  version?: string;
  size?: number;
  bom?: boolean;
  newline?: 'lf' | 'crlf' | 'mixed';
}

export interface WorkspaceFileSaveRequest { path: string; content: string; version: string; }

import type { ThreadRevertResponse } from './schema/v2/ThreadRevertResponse.js';
import type { ThreadAttachmentListResponse } from './schema/v2/ThreadAttachmentListResponse.js';
import type { ThreadSectionMoveResponse } from './schema/v2/ThreadSectionMoveResponse.js';
import type { ThreadMetadataUpdateResponse } from './schema/v2/ThreadMetadataUpdateResponse.js';
import type { ThreadGoalGetResponse } from './schema/v2/ThreadGoalGetResponse.js';
import type { HooksListResponse } from './schema/v2/HooksListResponse.js';
import type { CommandExecResponse } from './schema/v2/CommandExecResponse.js';
import type { CommandExecWriteResponse } from './schema/v2/CommandExecWriteResponse.js';
import type { CommandExecResizeResponse } from './schema/v2/CommandExecResizeResponse.js';
import type { CommandExecTerminateResponse } from './schema/v2/CommandExecTerminateResponse.js';
import type { ThreadGoalSetResponse } from './schema/v2/ThreadGoalSetResponse.js';
import type { ThreadGoalClearResponse } from './schema/v2/ThreadGoalClearResponse.js';
import type { ThreadSetNameResponse } from './schema/v2/ThreadSetNameResponse.js';
import type { ThreadArchiveResponse } from './schema/v2/ThreadArchiveResponse.js';
import type { ThreadUnarchiveResponse } from './schema/v2/ThreadUnarchiveResponse.js';
import type { ThreadForkResponse } from './schema/v2/ThreadForkResponse.js';
import type { ThreadUnsubscribeResponse } from './schema/v2/ThreadUnsubscribeResponse.js';
import type { ThreadCompactStartResponse } from './schema/v2/ThreadCompactStartResponse.js';
import type { ReviewStartResponse } from './schema/v2/ReviewStartResponse.js';
import type { ThreadListResponse } from './schema/v2/ThreadListResponse.js';
import type { ListMcpServerStatusResponse } from './schema/v2/ListMcpServerStatusResponse.js';
import type { SkillsListResponse } from './schema/v2/SkillsListResponse.js';
import type { GetAccountResponse } from './schema/v2/GetAccountResponse.js';
import type { GetAccountRateLimitsResponse } from './schema/v2/GetAccountRateLimitsResponse.js';
import type { FsReadFileResponse } from './schema/v2/FsReadFileResponse.js';
import type { FsWriteFileResponse } from './schema/v2/FsWriteFileResponse.js';
import type { FsCreateDirectoryResponse } from './schema/v2/FsCreateDirectoryResponse.js';
import type { FsRemoveResponse } from './schema/v2/FsRemoveResponse.js';

export interface NativeControlResults {
  'thread/revert': ThreadRevertResponse;
  'thread/attachment/list': ThreadAttachmentListResponse;
  'thread/section/move': ThreadSectionMoveResponse;
  'hooks/list': HooksListResponse;
  'thread/metadata/update': ThreadMetadataUpdateResponse;
  'fs/readFile': FsReadFileResponse;
  'fs/writeFile': FsWriteFileResponse;
  'fs/createDirectory': FsCreateDirectoryResponse;
  'fs/remove': FsRemoveResponse;
  'command/exec': CommandExecResponse;
  'command/exec/write': CommandExecWriteResponse;
  'command/exec/resize': CommandExecResizeResponse;
  'command/exec/terminate': CommandExecTerminateResponse;
  'thread/goal/get': ThreadGoalGetResponse;
  'thread/goal/set': ThreadGoalSetResponse;
  'thread/goal/clear': ThreadGoalClearResponse;
  'thread/name/set': ThreadSetNameResponse;
  'thread/archive': ThreadArchiveResponse;
  'thread/unarchive': ThreadUnarchiveResponse;
  'thread/fork': ThreadForkResponse;
  'thread/unsubscribe': ThreadUnsubscribeResponse;
  'thread/compact/start': ThreadCompactStartResponse;
  'review/start': ReviewStartResponse;
  'thread/list': ThreadListResponse;
  'mcpServerStatus/list': ListMcpServerStatusResponse;
  'skills/list': SkillsListResponse;
  'account/read': GetAccountResponse;
  'account/rateLimits/read': GetAccountRateLimitsResponse;
}
export const nativeControlResultRefs: Record<keyof NativeControlResults, string> = {
  'thread/revert': '#/definitions/v2/ThreadRevertResponse',
  'thread/attachment/list': '#/definitions/v2/ThreadAttachmentListResponse',
  'thread/section/move': '#/definitions/v2/ThreadSectionMoveResponse',
  'hooks/list': '#/definitions/v2/HooksListResponse',
  'thread/metadata/update': '#/definitions/v2/ThreadMetadataUpdateResponse',
  'fs/readFile': '#/definitions/v2/FsReadFileResponse',
  'fs/writeFile': '#/definitions/v2/FsWriteFileResponse',
  'fs/createDirectory': '#/definitions/v2/FsCreateDirectoryResponse',
  'fs/remove': '#/definitions/v2/FsRemoveResponse',
  'command/exec': '#/definitions/v2/CommandExecResponse',
  'command/exec/write': '#/definitions/v2/CommandExecWriteResponse',
  'command/exec/resize': '#/definitions/v2/CommandExecResizeResponse',
  'command/exec/terminate': '#/definitions/v2/CommandExecTerminateResponse',
  'thread/goal/get': '#/definitions/v2/ThreadGoalGetResponse',
  'thread/goal/set': '#/definitions/v2/ThreadGoalSetResponse',
  'thread/goal/clear': '#/definitions/v2/ThreadGoalClearResponse',
  'thread/name/set': '#/definitions/v2/ThreadSetNameResponse',
  'thread/archive': '#/definitions/v2/ThreadArchiveResponse',
  'thread/unarchive': '#/definitions/v2/ThreadUnarchiveResponse',
  'thread/fork': '#/definitions/v2/ThreadForkResponse',
  'thread/unsubscribe': '#/definitions/v2/ThreadUnsubscribeResponse',
  'thread/compact/start': '#/definitions/v2/ThreadCompactStartResponse',
  'review/start': '#/definitions/v2/ReviewStartResponse',
  'thread/list': '#/definitions/v2/ThreadListResponse',
  'mcpServerStatus/list': '#/definitions/v2/ListMcpServerStatusResponse',
  'skills/list': '#/definitions/v2/SkillsListResponse',
  'account/read': '#/definitions/v2/GetAccountResponse',
  'account/rateLimits/read': '#/definitions/v2/GetAccountRateLimitsResponse',
};

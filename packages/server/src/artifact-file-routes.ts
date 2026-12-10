import { resolve } from 'node:path';
import type { FastifyInstance } from 'fastify';
import type { ArtifactFileObservation } from '@webdcc/protocol';
import type { FsReadResponse } from '@webdcc/protocol';
import type { Store } from './store.js';
import type { WorkspaceFiles } from './workspace-files.js';

const fail = (statusCode: number, message: string): never => { throw Object.assign(new Error(message), { statusCode }); };
function location(input: unknown): { seq: number; path: string } {
  const value = input as { seq?: unknown; path?: unknown } | null;
  const seq = typeof value?.seq === 'string' && /^\d+$/u.test(value.seq) ? Number(value.seq) : value?.seq;
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1 || typeof value?.path !== 'string' || value.path.length > 8192) return fail(400, '成果位置无效');
  return { seq, path: value.path };
}

export function registerArtifactFileRoutes(app: FastifyInstance, store: Store, files: WorkspaceFiles): void {
  const observe = async (sessionId: string, seq: number, path: string): Promise<ArtifactFileObservation> => {
    const source = store.artifactFileSource(sessionId, seq, path);
    const result: ArtifactFileObservation = { sessionId, workspaceId: source.workspace.id, seq, path, observedAt: new Date().toISOString(), status: 'unavailable' };
    const workspacePath = source.artifact.path;
    if (workspacePath === undefined) return fail(404, '此文件不是该消息交付的成果');
    let file: FsReadResponse;
    try {
      file = await files.read(source.workspace.id, source.workspace.path, workspacePath);
    } catch (error) {
      const missing = (error as { statusCode?: number }).statusCode === 404;
      return { ...result, status: missing ? 'missing' : 'unavailable', reason: missing ? '此服务器工作区中找不到文件。' : '无法读取此工作区文件，请检查路径、权限或文件是否仍在工作区内。' };
    }
    // Revalidate after I/O: a removed session or reassigned workspace is not a
    // missing file and must not produce a successful source-bound response.
    const current = store.artifactFileSource(sessionId, seq, path);
    if (current.workspace.id !== source.workspace.id || current.workspace.path !== source.workspace.path) return fail(409, '成果工作区已改变，请重新打开');
    return { ...result, observedAt: new Date().toISOString(), status: 'available', file };
  };
  app.get('/api/sessions/:id/artifact-file', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const { seq, path } = location(request.query);
    return observe((request.params as { id: string }).id, seq, path);
  });
  app.post('/api/sessions/:id/artifact-file/continue', { bodyLimit: 16384 }, async (request, reply) => {
    reply.header('cache-control', 'no-store');
    const { seq, path } = location(request.body);
    const version = (request.body as { version?: unknown }).version;
    if (typeof version !== 'string' || !/^[a-f\d]{64}$/u.test(version)) return fail(400, '需要当前文件的完整内容版本');
    const sessionId = (request.params as { id: string }).id;
    const current = await observe(sessionId, seq, path);
    if (current.status !== 'available' || !current.file) return fail(409, current.reason ?? '当前文件不可读取，请重新核对');
    if (current.file.version === undefined) return fail(422, '文件超过完整读取上限，无法核对内容版本');
    if (current.file.version !== version) return fail(409, '文件已改变，请重新读取并确认当前版本');
    const source = store.artifactFileSource(sessionId, seq, path);
    // This is editable user input, never a hidden native prompt or a command.
    return { text: `继续修改这份成果。\n\n来源会话：${sessionId}\n来源消息：${seq}\n工作区：${source.workspace.id}\nWebDCC 服务器工作区文件：${JSON.stringify(resolve(source.workspace.path, source.artifact.path ?? path))}\n当前内容 SHA-256：${version}\n文件大小：${current.file.size} 字节\n核对时间：${current.observedAt}\n\n这是此服务器工作区当前读取到的文件；请先核对执行环境中的文件位置和内容版本。\n\n修改要求：` };
  });
}

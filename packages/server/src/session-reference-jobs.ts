import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ServerResponse } from 'node:http';
import type { FastifyInstance } from 'fastify';
import { join } from 'node:path';
import { lstat, realpath } from 'node:fs/promises';
import type { SessionReferenceLink } from '@webdcc/protocol';
import type { Store } from './store.js';
import { sessionReferenceChunks, sessionReferenceIdentity } from './session-reference.js';
import { copyWorkspaceAttachment, writeWorkspaceAttachment } from './workspace-attach.js';

type Job = {
  link: SessionReferenceLink; root: string; indexName: string; recordName: string;
  state: Record<string, unknown>; indexed?: Promise<void>; started?: Promise<void>; waiting: number;
};

// The REST handler starts a job on finish. Carry only this route's response
// through prepare's async file operations so a lost finish can be recovered.
const responses = new AsyncLocalStorage<{ response?: ServerResponse }>();
export function registerReferenceResponseHook(app: FastifyInstance): void {
  app.addHook('preHandler', (request, reply, done) => {
    if (request.method === 'POST' && request.routeOptions.url === '/api/sessions/:id/reference/link') {
      responses.run({ response: reply.raw }, done);
    } else done();
  });
}

/** Copy writes only a small index. Start after the HTTP response has finished. */
export class SessionReferenceJobs {
  private readonly jobs = new Map<string, Job>();
  private readonly cache = new Map<string, Job>();
  private closing = false;
  private readonly runners: Promise<void>[] = [Promise.resolve(), Promise.resolve()];
  private nextRunner = 0;
  constructor(private readonly store: Store) {}

  async prepare(sessionId: string): Promise<SessionReferenceLink> {
    if (this.closing) throw Object.assign(new Error('服务正在关闭，请稍后重试'), { statusCode: 503 });
    // Cached promises inherit async context. Don't retain the request through
    // the lifetime of the cache or the background workers.
    const scope = responses.getStore();
    const response = scope?.response;
    if (scope) delete scope.response;
    const identity = sessionReferenceIdentity(this.store, sessionId);
    const throughSeq = this.store.getSession(sessionId)!.lastSeq;
    const root = await realpath(identity.workspace.path), id = randomUUID();
    const key = JSON.stringify([identity, root, throughSeq]);
    const previous = this.cache.get(key);
    if (previous && previous.state['status'] !== 'failed') {
      if (previous.state['status'] === 'preparing' && this.jobs.has(previous.link.id)) return this.link(previous, response);
      const record = previous.state['record'] as { bytes: number } | undefined;
      const file = record ? await lstat(join(root, '.webdcc/uploads', previous.recordName)).catch(() => undefined) : undefined;
      if (record && file?.isFile() && file.size === record.bytes) {
        await this.index(previous, previous.state);
        return previous.link;
      }
    }
    if (this.jobs.size >= 32) throw Object.assign(new Error('正在准备的会话引用较多，请稍后重试'), { statusCode: 429 });
    const indexName = `reference-${id}.json`, recordName = `reference-${id}.md`;
    const link = { ...identity, id, throughSeq, indexPath: join(root, '.webdcc/uploads', indexName) };
    const job: Job = { link, root, indexName, recordName, waiting: 0, state: { status: 'preparing', instruction: '记录正在后台准备，请稍后重新读取本索引。若长时间未完成，请重新复制会话引用。' } };
    if (this.closing || this.jobs.size >= 32) throw Object.assign(new Error('会话引用准备暂不可用，请稍后重试'), { statusCode: 503 });
    this.jobs.set(id, job);
    // Publish the in-flight index too, so simultaneous callers share one job.
    job.indexed = this.index(job, job.state).catch(cause => {
      this.jobs.delete(id);
      if (this.cache.get(key) === job) this.cache.delete(key);
      throw cause;
    });
    this.cache.set(key, job);
    if (this.cache.size > 128) this.cache.delete(this.cache.keys().next().value!);
    return this.link(job, response);
  }

  private async link(job: Job, response?: ServerResponse): Promise<SessionReferenceLink> {
    if (job.started) return job.link;
    if (response) job.waiting++;
    await job.indexed;
    if (response) {
      // A successful finish starts the shared job immediately. If every caller
      // disconnected instead, finish publishing the index exactly once.
      const onClose = (): void => {
        if (--job.waiting === 0) this.start(job.link.id);
      };
      if (response.destroyed || response.closed || response.writableFinished) onClose();
      else response.once('close', onClose);
    }
    return job.link;
  }

  start(id: string): void {
    const job = this.jobs.get(id);
    if (!job || job.started) return;
    const runner = this.nextRunner++ % this.runners.length;
    job.started = this.runners[runner]!.then(() => new Promise<void>(resolve => setImmediate(resolve))).then(async () => {
      const progress = { events: 0 };
      try {
        if (await realpath(job.link.workspace.path) !== job.root) throw new Error('工作区路径已变化，请重新复制引用');
        const record = await writeWorkspaceAttachment(job.root, job.recordName, sessionReferenceChunks(this.store, job.link, job.link.throughSeq, progress));
        await this.index(job, { status: 'ready', record: { absolutePath: join(job.root, record.path), sha256: record.sha256, bytes: record.bytes, eventCount: progress.events },
          instruction: '使用文件读取工具分段读取 record.absolutePath，按原序号查阅完整记录。' });
      } catch (cause) {
        job.state = { status: 'failed', error: cause instanceof Error ? cause.message : String(cause), instruction: '本次准备失败，修正错误后重新复制引用。' };
        await this.index(job, job.state).catch(() => undefined);
      }
    }).finally(() => { this.jobs.delete(id); });
    this.runners[runner] = job.started;
  }

  private async index(job: Job, state: Record<string, unknown>): Promise<void> {
    if (await realpath(job.link.workspace.path) !== job.root) throw new Error('工作区路径已变化，请重新复制引用');
    await copyWorkspaceAttachment(job.root, job.indexName, Buffer.from(JSON.stringify({ formatVersion: 1, kind: 'webdcc-session-reference',
      sessionId: job.link.sessionId, agent: job.link.agent, nativeId: job.link.nativeId ?? null, title: job.link.title,
      throughSeq: job.link.throughSeq, updatedAt: new Date().toISOString(), ...state }, null, 2) + '\n'));
    job.state = state;
  }

  async close(): Promise<void> {
    this.closing = true;
    // Failed index writes already reject their callers and remove their job.
    // Never race an initial 'preparing' write against a final ready index.
    const indexed = await Promise.allSettled([...this.jobs.values()].map(job => job.indexed));
    for (const id of this.jobs.keys()) this.start(id);
    await Promise.all([...this.jobs.values()].map(job => job.started));
    const errors = indexed.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, '会话引用索引写入失败');
  }
}

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { realpath } from 'node:fs/promises';
import type { SessionReferenceLink } from '@webdcc/protocol';
import type { Store } from './store.js';
import { sessionReferenceChunks, sessionReferenceIdentity } from './session-reference.js';
import { copyWorkspaceAttachment, writeWorkspaceAttachment } from './workspace-attach.js';

type Job = { link: SessionReferenceLink; root: string; indexName: string; recordName: string; started?: Promise<void> };

/** Copy writes only a small index. Start after the HTTP response has finished. */
export class SessionReferenceJobs {
  private readonly jobs = new Map<string, Job>();
  private closing = false;
  private readonly runners: Promise<void>[] = [Promise.resolve(), Promise.resolve()];
  private nextRunner = 0;
  constructor(private readonly store: Store) {}

  async prepare(sessionId: string): Promise<SessionReferenceLink> {
    if (this.closing) throw Object.assign(new Error('服务正在关闭，请稍后重试'), { statusCode: 503 });
    if (this.jobs.size >= 32) throw Object.assign(new Error('正在准备的会话引用较多，请稍后重试'), { statusCode: 429 });
    const identity = sessionReferenceIdentity(this.store, sessionId);
    const throughSeq = this.store.getSession(sessionId)!.lastSeq;
    const root = await realpath(identity.workspace.path), id = randomUUID();
    const indexName = `reference-${id}.json`, recordName = `reference-${id}.md`;
    const link = { ...identity, id, throughSeq, indexPath: join(root, '.webdcc/uploads', indexName) };
    const job = { link, root, indexName, recordName };
    if (this.closing || this.jobs.size >= 32) throw Object.assign(new Error('会话引用准备暂不可用，请稍后重试'), { statusCode: 503 });
    this.jobs.set(id, job);
    try { await this.index(job, { status: 'preparing', instruction: '记录正在后台准备，请稍后重新读取本索引。若长时间未完成，请重新复制会话引用。' }); }
    catch (cause) { this.jobs.delete(id); throw cause; }
    return link;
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
        await this.index(job, { status: 'failed', error: cause instanceof Error ? cause.message : String(cause), instruction: '本次准备失败，修正错误后重新复制引用。' }).catch(() => undefined);
      }
    }).finally(() => { this.jobs.delete(id); });
    this.runners[runner] = job.started;
  }

  private async index(job: Job, state: Record<string, unknown>): Promise<void> {
    if (await realpath(job.link.workspace.path) !== job.root) throw new Error('工作区路径已变化，请重新复制引用');
    await copyWorkspaceAttachment(job.root, job.indexName, Buffer.from(JSON.stringify({ formatVersion: 1, kind: 'webdcc-session-reference',
      sessionId: job.link.sessionId, agent: job.link.agent, nativeId: job.link.nativeId ?? null, title: job.link.title,
      throughSeq: job.link.throughSeq, updatedAt: new Date().toISOString(), ...state }, null, 2) + '\n'));
  }

  async close(): Promise<void> {
    this.closing = true;
    for (const id of this.jobs.keys()) this.start(id);
    await Promise.all([...this.jobs.values()].map(job => job.started));
  }
}

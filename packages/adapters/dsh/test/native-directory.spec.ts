import { describe, expect, it } from 'vitest';
import { DshAdapter } from '../src/adapter.js';
import type { DshHostClient } from '../src/host.js';

function createFixture() {
  const adapter = new DshAdapter({ mode: 'attach', url: 'http://127.0.0.1:0' });
  const sessions = [
    {
      sessionId: 'dsh-s1',
      updatedAt: 2000,
      running: false,
      blank: false,
      cwd: '/workspace/app',
      projections: { kind: 'cached', asOfSeq: 4, values: { title: '排查部署问题' } },
    },
    {
      sessionId: 'dsh-subagent',
      updatedAt: 3000,
      running: false,
      blank: false,
      origin: 'subagent',
      parentSessionId: 'dsh-s1',
      cwd: '/workspace/app',
      projections: { kind: 'cached', asOfSeq: 2, values: { title: '子代理任务' } },
    },
    {
      sessionId: 'dsh-blank',
      updatedAt: 2500,
      running: false,
      blank: true,
      cwd: '/workspace/app',
      projections: { kind: 'cached', asOfSeq: 0, values: { title: '空白会话' } },
    },
    {
      sessionId: 'dsh-other-cwd',
      updatedAt: 4000,
      running: false,
      blank: false,
      cwd: '/workspace/other',
      projections: { kind: 'cached', asOfSeq: 3, values: { title: '其他工作区会话' } },
    },
  ];
  const records = [
    { type: 'event', event: { seq: 1, type: 'turn/start', time: 1001, data: {} } },
    { type: 'event', event: { seq: 2, type: 'user/message', time: 1002, data: { id: 'u1', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我检查状态' }] } } },
    { type: 'event', event: { seq: 3, type: 'assistant/message', time: 1003, data: { id: 'a1', message: { content: [{ type: 'text', text: '一切正常' }] } } } },
  ];
  const fakeClient = {
    rpc: async (method: string) => {
      if (method === 'session/list') return { items: sessions };
      if (method === 'session/page') return { cursor: 3, records, hasMore: false };
      throw new Error(`Unexpected method ${method}`);
    },
  } as unknown as DshHostClient;

  Object.assign(adapter, {
    ensureSidecar: async () => fakeClient,
    hostIdentity: async () => ({ status: 'verified', version: '0.2.2-rc.5', fingerprint: 'host-fp-1', url: 'http://127.0.0.1:3091' }),
    client: fakeClient,
  });

  return { adapter };
}

describe('DSH native session directory and preview', () => {
  it('filters by workspace cwd, excludes subagent/blank sessions, supports title search and previews messages', async () => {
    const { adapter } = createFixture();
    const dir = await adapter.listNativeSessionDirectory('/workspace/app', { offset: 0, limit: 50 });
    expect(dir.agent).toBe('dsh');
    expect(dir.entries).toHaveLength(1);
    expect(dir.entries[0]).toMatchObject({ nativeId: 'dsh-s1', title: '排查部署问题', lastModified: 2000, cwd: '/workspace/app' });

    const miss = await adapter.listNativeSessionDirectory('/workspace/app', { offset: 0, limit: 50, query: '不存在' });
    expect(miss.entries).toEqual([]);
    expect(miss.searchScope).toBe('title');

    const entry = dir.entries[0]!;
    const preview = await adapter.previewNativeSession('/workspace/app', entry.nativeId, {
      offset: 0,
      limit: 50,
      revision: entry.revision,
      profileFingerprint: dir.profileFingerprint,
    });
    expect(preview.messages).toEqual([
      { type: 'user', uuid: 'u1', message: { content: [{ type: 'text', text: '帮我检查状态' }] } },
      { type: 'assistant', uuid: 'a1', message: { content: [{ type: 'text', text: '一切正常' }] } },
    ]);
    expect(preview.hasMore).toBe(false);

    await expect(adapter.previewNativeSession('/workspace/app', entry.nativeId, {
      offset: 0,
      limit: 50,
      revision: '0'.repeat(64),
      profileFingerprint: dir.profileFingerprint,
    })).rejects.toThrow('已变化');
  });
});

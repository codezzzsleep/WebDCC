import { expect, it } from 'vitest';
import { DraftConflictError, DraftController, type InputDraft, type InputDraftStore } from './draft-controller.js';

type Part = { type: string; fileId?: string };
function backend() {
  const values = new Map<string, InputDraft<Part>>();
  const store: InputDraftStore<Part> = {
    async getDraft(id) { return values.get(id); },
    async putDraft(draft, expected) {
      if ((values.get(draft.sessionId)?.revision ?? 0) !== expected) throw new DraftConflictError();
      values.set(draft.sessionId, structuredClone(draft));
    },
  };
  return { values, store };
}
function tabStorage() {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem(key: string, value: string) { items.set(key, value); },
    removeItem(key: string) { items.delete(key); },
  };
}
it('an immediate full navigation restores the pending edit over the empty durable draft in the same tab', async () => {
  const { store, values } = backend(); const tab = tabStorage();
  values.set('A', { sessionId: 'A', revision: 0, text: '', contentParts: { version: 1, parts: [] }, updatedAt: 1 });
  // The old document goes away before IndexedDB commits.
  const before = new DraftController({ ...store, putDraft: () => new Promise<void>(() => {}) }, tab);
  await before.open('A');
  before.update('保留草稿', { version: 1, parts: [{ type: 'image', fileId: 'image' }] });
  await Promise.resolve();
  before.checkpoint();
  expect(values.get('A')?.text).toBe('');
  const after = new DraftController(store, tab);
  expect((await after.open('B')).text).toBe('');
  expect((await after.open('A')).text).toBe('保留草稿');
  await after.flush();
  expect(values.get('A')).toMatchObject({ revision: 1, text: '保留草稿', contentParts: { parts: [{ fileId: 'image' }] } });
  after.checkpoint();
  expect(tab.items.size).toBe(0);
});
it('recovers queued edits when the first write commits after pagehide, including a pending clear', async () => {
  const { store, values } = backend(); const tab = tabStorage();
  let commit!: () => Promise<void>;
  const before = new DraftController({ ...store, putDraft: (draft, expected) => {
    commit = () => store.putDraft(draft, expected);
    return new Promise<void>(() => {});
  } }, tab);
  await before.open('A');
  before.update('already sent');
  before.clearIfUnchanged(before.token()!);
  await Promise.resolve();
  before.checkpoint();
  await commit();
  expect(values.get('A')?.text).toBe('already sent');
  const after = new DraftController(store, tab);
  await after.open('A'); await after.flush();
  expect(values.get('A')).toMatchObject({ revision: 2, text: '' });
});
it('does not overwrite another tab that committed a different edit while navigating', async () => {
  const { store, values } = backend(); const tab = tabStorage();
  const before = new DraftController({ ...store, putDraft: () => new Promise<void>(() => {}) }, tab);
  await before.open('A'); before.update('first'); before.update('mine');
  await Promise.resolve(); before.checkpoint();
  values.set('A', { sessionId: 'A', revision: 1, text: 'other tab', contentParts: { version: 1, parts: [] }, updatedAt: 2 });
  const after = new DraftController(store, tab);
  await after.open('A');
  await expect(after.flush()).rejects.toBeInstanceOf(DraftConflictError);
  expect(after.snapshot()?.text).toBe('mine');
  expect(values.get('A')?.text).toBe('other tab');
  await after.resolveConflict('stored');
  expect(after.snapshot()?.text).toBe('other tab');
});
it('a late A read cannot overwrite B text or attachments, and reopened drafts restore both', async () => {
  const { store, values } = backend(); let finish!: (draft: InputDraft<Part>) => void;
  const load = store.getDraft;
  store.getDraft = async id => id === 'A' ? new Promise(resolve => { finish = resolve; }) : load(id);
  const drafts = new DraftController(store);
  const opening = drafts.open('A');
  await drafts.open('B');
  drafts.update('  B\r\ntext  ', { version: 1, parts: [{ type: 'image', fileId: 'B-image' }] });
  await drafts.flush();
  finish({ sessionId: 'A', revision: 7, text: 'A-old', contentParts: { version: 1, parts: [{ type: 'image', fileId: 'A-image' }] }, updatedAt: 1 });
  await opening;
  expect(drafts.snapshot()).toMatchObject({ sessionId: 'B', text: '  B\r\ntext  ', contentParts: { parts: [{ fileId: 'B-image' }] } });
  const restored = new DraftController({ ...store, getDraft: async id => values.get(id) });
  await restored.open('B');
  expect(restored.snapshot()).toMatchObject({ text: '  B\r\ntext  ', contentParts: { parts: [{ fileId: 'B-image' }] } });
});
it('an older overlapping restore for the same Session cannot replace a newer stored revision', async () => {
  const { store } = backend(); let releaseOld!: (draft: InputDraft<Part>) => void; let calls = 0;
  store.getDraft = async id => {
    calls++;
    if (calls === 1) return new Promise(resolve => { releaseOld = resolve; });
    return { sessionId: id, revision: 2, text: 'newer restore', contentParts: { version: 1, parts: [{ type: 'image', fileId: 'new' }] }, updatedAt: 2 };
  };
  const drafts = new DraftController(store);
  const older = drafts.open('A');
  await expect(drafts.open('A')).resolves.toMatchObject({ revision: 2, text: 'newer restore' });
  releaseOld({ sessionId: 'A', revision: 1, text: 'stale restore', contentParts: { version: 1, parts: [{ type: 'image', fileId: 'old' }] }, updatedAt: 1 });
  await older;
  expect(drafts.snapshot()).toMatchObject({ revision: 2, text: 'newer restore', contentParts: { parts: [{ fileId: 'new' }] } });
});
it('an obsolete restore failure cannot mark the newer session draft as failed', async () => {
  const { store } = backend(); let rejectOld!: (error: Error) => void; let calls = 0;
  store.getDraft = async id => {
    calls++;
    if (calls === 1) return new Promise((_resolve, reject) => { rejectOld = reject; });
    return { sessionId: id, revision: 2, text: 'current', contentParts: { version: 1, parts: [] }, updatedAt: 2 };
  };
  const drafts = new DraftController(store); const old = drafts.open('A');
  await drafts.open('A'); rejectOld(new Error('stale read failed'));
  await expect(old).rejects.toThrow('stale read failed');
  expect(drafts.error('A')).toBeUndefined();
  expect(drafts.snapshot()?.text).toBe('current');
});
it('CAS conflict preserves unsaved text and attachment identity without blindly overwriting another tab', async () => {
  const { store, values } = backend(); const drafts = new DraftController(store);
  await drafts.open('A');
  values.set('A', { sessionId: 'A', revision: 1, text: 'other tab', contentParts: { version: 1, parts: [] }, updatedAt: 1 });
  drafts.update('mine', { version: 1, parts: [{ type: 'file', fileId: 'my-file' }] });
  await expect(drafts.flush()).rejects.toBeInstanceOf(DraftConflictError);
  expect(drafts.snapshot()).toMatchObject({ text: 'mine', contentParts: { parts: [{ fileId: 'my-file' }] } });
  await expect(drafts.retrySave()).rejects.toBeInstanceOf(DraftConflictError);
  expect(values.get('A')?.text).toBe('other tab');
  await drafts.open('B'); await drafts.open('A');
  expect(drafts.snapshot()?.text).toBe('mine');
  await drafts.resolveConflict('stored'); expect(drafts.snapshot()?.text).toBe('other tab');
  values.set('A', { sessionId: 'A', revision: 2, text: 'other tab again', contentParts: { version: 1, parts: [] }, updatedAt: 2 });
  drafts.update('my final choice', { version: 1, parts: [{ type: 'file', fileId: 'my-file' }] });
  await expect(drafts.flush()).rejects.toBeInstanceOf(DraftConflictError);
  await drafts.resolveConflict('local'); await drafts.flush();
  expect(values.get('A')).toMatchObject({ revision: 3, text: 'my final choice', contentParts: { parts: [{ fileId: 'my-file' }] } });
});
it('durable-save failure stays visible, retries the current bytes, and clears only an unchanged submission revision', async () => {
  const { store, values } = backend(); const put = store.putDraft; let fail = true;
  store.putDraft = async (draft, expected) => { if (fail) throw new Error('quota'); return put(draft, expected); };
  const drafts = new DraftController(store); await drafts.open('A');
  drafts.update('keep', { version: 1, parts: [{ type: 'image', fileId: 'image' }] });
  await expect(drafts.flush()).rejects.toThrow('quota');
  fail = false; await drafts.retrySave();
  expect(values.get('A')?.text).toBe('keep');
  const token = drafts.token()!; drafts.update('typed while sending');
  expect(drafts.clearIfUnchanged(token)).toBe(false);
  expect(drafts.snapshot()?.text).toBe('typed while sending');
  expect(drafts.clearIfUnchanged(drafts.token()!)).toBe(true); await drafts.flush();
  expect(values.get('A')).toMatchObject({ text: '', contentParts: { parts: [] } });
});
it('editing while a failed save is retried remains in the durable write queue', async () => {
  const { store, values } = backend(); const put = store.putDraft; const get = store.getDraft;
  let fail = true; let retrying = false; let started!: () => void; let finish!: () => void;
  const readStarted = new Promise<void>(resolve => { started = resolve; });
  const readReleased = new Promise<void>(resolve => { finish = resolve; });
  store.putDraft = async (draft, expected) => { if (fail) throw new Error('quota'); return put(draft, expected); };
  store.getDraft = async id => { if (retrying) { started(); await readReleased; } return get(id); };
  const drafts = new DraftController(store); await drafts.open('A'); drafts.update('first');
  await expect(drafts.flush()).rejects.toThrow('quota');
  fail = false; retrying = true;
  const retry = drafts.retrySave(); await readStarted;
  drafts.update('new bytes\r\n', { version: 1, parts: [{ type: 'image', fileId: 'new-image' }] });
  finish(); await retry; await drafts.flush();
  expect(values.get('A')).toMatchObject({ revision: 2, text: 'new bytes\r\n', contentParts: { parts: [{ fileId: 'new-image' }] } });
  expect(drafts.snapshot()).toMatchObject({ revision: 2, text: 'new bytes\r\n' });
  expect(drafts.error()).toBeUndefined();
});
it('a rejected cloud choice preserves local durability and a late accepted choice cannot fill another Session', async () => {
  const { store, values } = backend(); const drafts = new DraftController(store);
  await drafts.open('A'); drafts.update('local bytes'); await drafts.flush();
  await expect(drafts.replaceFromRemote(async () => { throw new Error('remote CAS rejected'); })).rejects.toThrow('remote CAS');
  expect(drafts.snapshot()?.text).toBe('local bytes');
  drafts.update('new local bytes'); await drafts.flush(); expect(values.get('A')?.text).toBe('new local bytes');
  let release!: () => void; let began!: () => void;
  const started = new Promise<void>(resolve => { began = resolve; });
  const choosing = drafts.replaceFromRemote(async (sessionId, revision) => {
    began(); await new Promise<void>(resolve => { release = resolve; });
    return { sessionId, revision: revision + 1, text: 'chosen cloud', contentParts: { version: 1, parts: [] }, updatedAt: 3 };
  });
  await started; expect(drafts.loading()).toBe(true);
  await drafts.open('B'); release(); await choosing;
  expect(drafts.snapshot()).toMatchObject({ sessionId: 'B', text: '' });
});

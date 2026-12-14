import { expect, it } from 'vitest';
import { ComposerInputController, shouldSubmitComposerEnter, stepPromptHistory, type ComposerInputCapabilities, type PreparedPart, type PromptHistoryState } from './composer-input-controller.js';
import { DraftController, type InputDraft } from './draft-controller.js';
import { UploadController, UploadTaskConflictError, type UploadTask } from './upload-controller.js';

function controls() {
  const draftValues = new Map<string, InputDraft<PreparedPart>>(); const tasks = new Map<string, UploadTask>();
  const drafts = new DraftController<PreparedPart>({ getDraft: async id => draftValues.get(id), putDraft: async draft => { draftValues.set(draft.sessionId, structuredClone(draft)); } });
  const uploads = new UploadController({ store: { getUpload: async id => tasks.get(id), listUploads: async id => [...tasks.values()].filter(task => task.sessionId === id), putUpload: async (task, expectedRevision) => {
    const current = tasks.get(task.id); const revision = current?.revision ?? 0;
    if (revision !== expectedRevision) throw new UploadTaskConflictError(current);
    const committed = { ...task, revision: revision + 1 }; tasks.set(task.id, committed); return committed;
  } } });
  const capability: ComposerInputCapabilities = { contentTypes: ['text', 'image', 'file'], inputModalities: ['text', 'image'], intents: ['send', 'queue', 'steer'], running: false };
  return { drafts, uploads, tasks, capability, composer: new ComposerInputController(drafts, uploads, () => capability) };
}
it('prompt history saves the pre-navigation draft, walks oldest and newest, then restores the draft', () => {
  const history = ['newest', 'middle', 'oldest'];
  let state: PromptHistoryState = { index: -1, draftBeforeHistory: '' };
  let text = 'unfinished draft';
  let step = stepPromptHistory(state, 'up', text, history); state = step.state; text = step.text;
  expect(text).toBe('newest'); expect(state).toEqual({ index: 0, draftBeforeHistory: 'unfinished draft' });
  step = stepPromptHistory(state, 'up', text, history); state = step.state; text = step.text;
  expect(text).toBe('middle');
  step = stepPromptHistory(state, 'up', text, history); state = step.state; text = step.text;
  expect(text).toBe('oldest');
  step = stepPromptHistory(state, 'up', text, history); state = step.state; text = step.text;
  expect(text).toBe('oldest');
  step = stepPromptHistory(state, 'down', text, history); state = step.state; text = step.text;
  expect(text).toBe('middle');
  step = stepPromptHistory(state, 'down', text, history); state = step.state; text = step.text;
  expect(text).toBe('newest');
  step = stepPromptHistory(state, 'down', text, history); state = step.state; text = step.text;
  expect(text).toBe('unfinished draft'); expect(state.index).toBe(-1);
  expect(stepPromptHistory(state, 'down', text, history)).toMatchObject({ text: 'unfinished draft', state: { index: -1 } });
});
it('prompt history starts from an empty draft and resets when the recalled text is manually edited', () => {
  const history = ['newest', 'older'];
  let result = stepPromptHistory({ index: -1, draftBeforeHistory: '' }, 'up', '', history);
  expect(result).toMatchObject({ text: 'newest', state: { index: 0, draftBeforeHistory: '' } });
  result = stepPromptHistory(result.state, 'down', 'manual edit', history);
  expect(result).toMatchObject({ text: 'manual edit', state: { index: -1, draftBeforeHistory: 'manual edit' } });
  result = stepPromptHistory(result.state, 'up', 'manual edit', history);
  expect(result).toMatchObject({ text: 'newest', state: { index: 0, draftBeforeHistory: 'manual edit' } });
  expect(stepPromptHistory({ index: -1, draftBeforeHistory: '' }, 'up', 'keep me', []).text).toBe('keep me');
});
it('submits Enter variants without consuming IME commit keys or Shift+Enter newlines', () => {
  const key = (overrides: Partial<{ key: string; shiftKey: boolean; isComposing: boolean; keyCode: number }> = {}) => ({
    key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13, ...overrides,
  });
  expect(shouldSubmitComposerEnter(key(), undefined, 1000)).toBe(true);
  const ctrlEnter = { ...key(), ctrlKey: true };
  expect(shouldSubmitComposerEnter(ctrlEnter, undefined, 1000)).toBe(true);
  expect(shouldSubmitComposerEnter(key({ shiftKey: true }), undefined, 1000)).toBe(false);
  expect(shouldSubmitComposerEnter(key({ keyCode: 13 }), 950, 1000)).toBe(false);
  expect(shouldSubmitComposerEnter(key({ isComposing: true }), undefined, 1000)).toBe(false);
  expect(shouldSubmitComposerEnter(key({ keyCode: 229 }), undefined, 1000)).toBe(false);
  expect(shouldSubmitComposerEnter(key({ key: 'a' }), undefined, 1000)).toBe(false);
  expect(shouldSubmitComposerEnter(key(), 899, 1000)).toBe(true);
});
it('click and Enter share the upload guard and cannot enqueue a missing attachment', async () => {
  const { drafts, uploads, tasks, composer } = controls(); await drafts.open('A');
  tasks.set('task', { id: 'task', sessionId: 'A', state: 'uploading', kind: 'image', name: 'a.png', mime: 'image/png', size: 1, sha256: 'a'.repeat(64), received: [], updatedAt: 1 });
  await uploads.restore('A');
  drafts.update('  original\r\n  ', { version: 1, parts: [{ type: 'image', uploadTaskId: 'task' }] });
  let enqueued = 0;
  expect(composer.reason('send')).toBeDefined();
  expect(await composer.submit('send', async () => { enqueued++; return { commandId: 'unexpected' }; })).toMatchObject({ submitted: false });
  expect(enqueued).toBe(0); expect(drafts.snapshot()?.text).toBe('  original\r\n  ');
});
it('pure-image submission resolves a durable upload fileId and refuses a model without declared image support', async () => {
  const { drafts, uploads, tasks, composer, capability } = controls(); await drafts.open('A');
  tasks.set('task', { id: 'task', sessionId: 'A', state: 'completed', kind: 'image', fileId: 'actual-image', name: 'a.png', mime: 'image/png', size: 1, sha256: 'a'.repeat(64), received: [], updatedAt: 1 });
  await uploads.restore('A'); drafts.update('', { version: 1, parts: [{ type: 'image', uploadTaskId: 'task' }] });
  capability.inputModalities = ['text']; expect(composer.reason('send')).toContain('未声明');
  capability.inputModalities = ['text', 'image'];
  let sent: unknown;
  expect(await composer.submit('send', async input => { sent = input; return { commandId: 'saved-command' }; })).toEqual({ submitted: true });
  expect(sent).toMatchObject({ sessionId: 'A', text: '', contentParts: { version: 1, parts: [{ type: 'image', fileId: 'actual-image' }] } });
  expect(drafts.snapshot()?.contentParts.parts).toEqual([]);
});
it('late upload results cannot cross A/B generations and late command acceptance preserves newly typed text', async () => {
  const { drafts, composer } = controls(); await drafts.open('A');
  const token = drafts.token()!; await drafts.open('B');
  expect(composer.appendPart(token, { type: 'image', fileId: 'A-image' })).toBe(false);
  drafts.update('  exact\r\nbytes  ');
  let finish!: () => void; let input: unknown; let began!: () => void;
  const started = new Promise<void>(resolve => { began = resolve; });
  const sending = composer.submit('send', async value => { input = value; began(); return new Promise(resolve => { finish = () => resolve({ commandId: 'accepted' }); }); });
  await started;
  drafts.update('new draft'); finish(); await sending;
  expect(input).toMatchObject({ sessionId: 'B', text: '  exact\r\nbytes  ' });
  expect(drafts.snapshot()?.text).toBe('new draft');
});
it('attachment hashing blocks Enter in its original Session and cannot append into a later Session', async () => {
  const { drafts, tasks, capability } = controls(); await drafts.open('A'); drafts.update('A body');
  let finish!: () => void;
  const digest = new Promise<string>(resolve => { finish = () => resolve('a'.repeat(64)); });
  const uploads = new UploadController({ digest: async () => digest, store: { getUpload: async id => tasks.get(id),
    listUploads: async id => [...tasks.values()].filter(task => task.sessionId === id), putUpload: async (task, expectedRevision) => {
      const current = tasks.get(task.id); const revision = current?.revision ?? 0;
      if (revision !== expectedRevision) throw new UploadTaskConflictError(current);
      const committed = { ...task, revision: revision + 1 }; tasks.set(task.id, committed); return committed;
    } } });
  const composer = new ComposerInputController(drafts, uploads, () => capability);
  const selecting = composer.addAttachment(new File(['data'], 'file.txt', { type: 'text/plain' }), 'file');
  expect(composer.reason('send')).toContain('正在准备');
  expect(await composer.submit('send', async () => { throw new Error('must not enqueue while hashing'); })).toMatchObject({ submitted: false });
  await drafts.open('B'); drafts.update('B body'); finish();
  const selected = await selecting;
  expect(selected).toMatchObject({ attached: false, task: { sessionId: 'A', name: 'file.txt' } });
  expect(drafts.snapshot()).toMatchObject({ sessionId: 'B', text: 'B body', contentParts: { parts: [] } });
});
it('a user-confirmed workspace reference keeps concurrent text edits and blocks sending while copying', async () => {
  const { drafts, composer } = controls(); await drafts.open('A');
  const part = { type: 'file', fileId: 'chosen-file', name: '引文 "draft".md' };
  drafts.update('original', { version: 1, parts: [part] });
  let finish!: (value: { path: string; fileId: string }) => void;
  const copying = composer.referenceAttachment(part, async () => new Promise(resolve => { finish = resolve; }));
  expect(composer.reason('send')).toContain('正在准备');
  drafts.update('edited while copying');
  const path = '.webdcc/uploads/chosen-file-引文 "draft".md';
  finish({ path, fileId: part.fileId }); expect(await copying).toBe(true);
  expect(drafts.snapshot()?.text).toBe(`edited while copying\n${JSON.stringify(path)}`);
  expect(drafts.snapshot()?.contentParts.parts).toEqual([{ type: 'text', text: `edited while copying\n${JSON.stringify(path)}` }]);
});
it('removing a file during a copy cannot reinsert it or its path into the draft', async () => {
  const { drafts, composer } = controls(); await drafts.open('A');
  const part = { type: 'file', fileId: 'removed-file' };
  drafts.update('keep this', { version: 1, parts: [part] });
  let finish!: (value: { path: string; fileId: string }) => void;
  const copying = composer.referenceAttachment(part, async () => new Promise(resolve => { finish = resolve; }));
  drafts.update('keep this', { version: 1, parts: [] });
  finish({ path: '.webdcc/uploads/removed-file.md', fileId: part.fileId });
  expect(await copying).toBe(false);
  expect(drafts.snapshot()).toMatchObject({ text: 'keep this', contentParts: { parts: [] } });
});
it('editing native text elements cannot submit stale byte spans and can explicitly prepare the edited text again', async () => {
  const { drafts, composer } = controls(); await drafts.open('A');
  drafts.update('old', { version: 1, parts: [{ type: 'text', text: 'old', elements: [{ byteRange: { start: 0, end: 3 }, placeholder: 'old' }] }] });
  drafts.update('different text'); expect(composer.reason('send')).toContain('文字元素');
  let submitted = false;
  expect(await composer.submit('send', async () => { submitted = true; return { commandId: 'unexpected' }; })).toMatchObject({ submitted: false });
  expect(submitted).toBe(false);
  drafts.update('different text', { version: 1, parts: [{ type: 'text', text: 'different text' }] });
  expect(await composer.submit('send', async input => { expect(input.text).toBe('different text'); return { commandId: 'durable' }; })).toEqual({ submitted: true });
});

it('a native input mode survives attachments, durable submission and draft clearing; an unverified mode or steer cannot be submitted', async () => {
  const { drafts, composer, capability } = controls(); await drafts.open('A');
  drafts.update('  原文  ', { version: 1, parts: [], collaborationMode: 'plan' });
  expect(composer.reason('send')).toContain('暂时无法使用所选执行方式');
  capability.collaborationModes = ['plan', 'default'];
  expect(composer.reason('steer')).toContain('不能改变输入模式');
  expect(composer.appendPart(drafts.token()!, { type: 'text', text: '  原文  ' })).toBe(true);
  let submitted: unknown;
  expect(await composer.submit('send', async input => { submitted = input; return { commandId: 'mode-input' }; })).toEqual({ submitted: true });
  expect(submitted).toMatchObject({ text: '  原文  ', contentParts: { collaborationMode: 'plan', parts: [{ type: 'text', text: '  原文  ' }] } });
  expect(drafts.snapshot()?.contentParts).toEqual({ version: 1, parts: [], collaborationMode: 'plan' });
  await drafts.open('B'); expect(drafts.snapshot()?.contentParts.collaborationMode).toBeUndefined();
  await drafts.open('A'); expect(drafts.snapshot()?.contentParts.collaborationMode).toBe('plan');
});

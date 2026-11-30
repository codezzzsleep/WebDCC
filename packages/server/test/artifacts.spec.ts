import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { artifactFormAt, artifactValues, parseArtifactForm, type ArtifactFormState } from '@webdcc/protocol';
import { expect, it } from 'vitest';
import { createTestApp, seedWorkspaceAndSession } from './helpers.js';
import { openDb } from '../src/db.js';
import { Store } from '../src/store.js';

const declaration = JSON.stringify({ type: 'form', title: 'Project feedback', fields: [
  { id: 'choice', label: 'Priority', type: 'select', options: ['Accessibility', 'Performance'], required: true },
  { id: 'notes', label: 'Notes', type: 'textarea' }, { id: 'count', label: 'Count', type: 'number' },
  { id: 'confirm', label: 'Confirm', type: 'checkbox', required: true },
] });
const text = `An interactive result.\n\n\`\`\`artifact\n${declaration}\n\`\`\``;
const offset = text.indexOf('```artifact');
const values = { choice: 'Accessibility', notes: 'Keep the complete text.\n第二行', count: 0, confirm: true };

it('validates actual Markdown boundaries, field identities and typed answers', () => {
  const form = parseArtifactForm(declaration)!;
  expect(artifactFormAt(text, offset)).toEqual(form);
  expect(artifactFormAt(text, offset + 1)).toBeUndefined();
  expect(artifactFormAt('````text\n' + text + '\n````', offset + 9)).toBeUndefined();
  expect(artifactValues(form, values)).toEqual(values);
  for (const invalid of [{ ...values, choice: 'Invented' }, { ...values, count: '0' }, { ...values, confirm: false }, { ...values, notes: 'x'.repeat(8001) }, { ...values, extra: 'unsupported' }]) expect(artifactValues(form, invalid)).toBeUndefined();
  expect(parseArtifactForm(JSON.stringify({ type: 'form', title: 'Duplicate IDs', fields: [form.fields[0], form.fields[0]] }))).toBeUndefined();
  expect(parseArtifactForm('{malformed')).toBeUndefined();
});

it.each(['codex', 'claude-code', 'dsh'])('persists %s Artifacts with authenticated, exact-source and idempotent submissions', async agent => {
  const ctx = await createTestApp();
  try {
    const { sessionId } = await seedWorkspaceAndSession(ctx, agent);
    const other = await seedWorkspaceAndSession(ctx, agent);
    const message = ctx.store.appendEvent({ sessionId, turnId: 'turn', itemKey: 'answer', kind: 'assistant.message', data: { text, phase: 'final' } });
    const spoof = ctx.store.appendEvent({ sessionId, itemKey: 'user', kind: 'user.message', data: { text } });
    const before = ctx.store.allEvents(sessionId);
    const url = `/api/sessions/${sessionId}/artifacts/${message.seq}/${offset}`;
    const headers = { cookie: ctx.cookie };
    expect((await ctx.app.inject({ url })).statusCode).toBe(401);
    const initial = await ctx.app.inject({ url, headers });
    expect(initial.statusCode).toBe(200); expect(initial.headers['cache-control']).toBe('no-store');
    expect(initial.json<ArtifactFormState>()).toEqual({ form: parseArtifactForm(declaration), submissions: [] });
    for (const invalidUrl of [url.replace(sessionId, other.sessionId), url.replace(String(message.seq) + '/', String(spoof.seq) + '/'), url.replace(/\d+$/, String(offset + 1))]) {
      expect((await ctx.app.inject({ url: invalidUrl, headers })).statusCode).toBe(404);
    }
    const payload = { id: randomUUID(), values };
    expect((await ctx.app.inject({ method: 'POST', url: url + '/submissions', payload })).statusCode).toBe(401);
    const saved = await ctx.app.inject({ method: 'POST', url: url + '/submissions', headers, payload });
    expect(saved.statusCode).toBe(200);
    const retry = await ctx.app.inject({ method: 'POST', url: url + '/submissions', headers, payload: { id: payload.id, values: { confirm: true, count: 0, notes: values.notes, choice: values.choice } } });
    expect(retry.json()).toEqual(saved.json());
    expect((await ctx.app.inject({ method: 'POST', url: url + '/submissions', headers, payload: { ...payload, values: { ...values, notes: 'changed' } } })).statusCode).toBe(409);
    expect((await ctx.app.inject({ method: 'POST', url: url + '/submissions', headers, payload: { id: randomUUID(), values: { ...values, choice: 'Invented' } } })).statusCode).toBe(400);
    expect((await ctx.app.inject({ url, headers })).json<ArtifactFormState>().submissions).toEqual([saved.json()]);
    expect(ctx.store.allEvents(sessionId)).toEqual(before);
  } finally { await ctx.close(); }
});

it('retains submissions through server restart and paginates equal timestamps without duplicates', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wdcc-artifact-db-'));
  const dbPath = join(directory, 'state.db');
  const ctx = await createTestApp({}, undefined, {}, { dbPath });
  let sessionId: string, seq: number;
  try {
    ({ sessionId } = await seedWorkspaceAndSession(ctx));
    seq = ctx.store.appendEvent({ sessionId, itemKey: 'form', kind: 'assistant.message', data: { text } }).seq;
    for (let i = 0; i < 105; i++) ctx.store.submitArtifact(sessionId, seq, offset, { id: randomUUID(), values: { ...values, count: i } });
  } finally { await ctx.close(); }
  const db = openDb(dbPath);
  try {
    const store = new Store(db);
    const first = store.artifactState(sessionId, seq, offset).submissions;
    expect(first).toHaveLength(100);
    const last = first.at(-1)!;
    const second = store.artifactState(sessionId, seq, offset, { at: last.submittedAt, id: last.id }).submissions;
    expect(second).toHaveLength(5);
    expect(new Set([...first, ...second].map(entry => entry.id)).size).toBe(105);
  } finally { db.close(); await rm(directory, { recursive: true, force: true }); }
});

it('serves the same downloadable delivery Skill for all Agents without a native connection', async () => {
  const ctx = await createTestApp();
  try {
    expect((await ctx.app.inject({ url: '/api/artifact-skill' })).statusCode).toBe(401);
    const headers = { cookie: ctx.cookie };
    const guide = await ctx.app.inject({ url: '/api/artifact-skill', headers });
    const download = await ctx.app.inject({ url: '/api/artifact-skill?download=1', headers });
    expect(guide.statusCode).toBe(200); expect(download.body).toBe(guide.json().text);
    expect(download.headers['content-disposition']).toContain('SKILL.md');
    expect(artifactFormAt(download.body, download.body.indexOf('```artifact'))).toBeDefined();
    expect(ctx.store.listSessions()).toEqual([]);
  } finally { await ctx.close(); }
});

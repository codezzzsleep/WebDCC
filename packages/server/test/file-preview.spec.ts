import { writeFile } from 'node:fs/promises';
import { expect, it, vi } from 'vitest';
import type { FilePreview } from '@webdcc/protocol';
import { createTestApp } from './helpers.js';
import { MAX_EDIT_BYTES } from '../src/workspace-files.js';

it('previews uploaded text, documents and images through an authenticated reader while preserving original downloads', async () => {
  const ctx = await createTestApp();
  try {
    const cases = [
      ['说明.md', 'text/markdown', Buffer.from('# 原始说明\r\n正文'), 'markdown'],
      ['page.html', 'text/html', Buffer.from('<h1>原始页面</h1>'), 'html'],
      ['shape.svg', 'image/svg+xml', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image'],
      ['report.pdf', 'application/pdf', Buffer.from('%PDF-1.4\n%%EOF'), 'pdf'],
      ['flow.mmd', 'text/plain', Buffer.from('graph TD\n A-->B'), 'mermaid'],
      ['code.ts', 'text/plain', Buffer.from('const 原文 = 1;'), 'text'],
      ['empty.txt', 'text/plain', Buffer.alloc(0), 'text'],
      ['archive.zip', 'application/zip', Buffer.from([80, 75, 0, 1, 255]), 'unsupported'],
    ] as const;
    for (const [name, mime, bytes, kind] of cases) {
      const file = await ctx.files.putBuffer(bytes, name, mime), url = `/api/files/${file.id}/preview`;
      expect((await ctx.app.inject(url)).statusCode).toBe(401);
      const result = await ctx.app.inject({ url, headers: { cookie: ctx.cookie } });
      expect(result.statusCode, result.body).toBe(200); expect(result.headers['cache-control']).toBe('no-store');
      expect(result.json<FilePreview>()).toMatchObject({ file, kind, truncated: false });
      if (kind === 'text' || kind === 'markdown' || kind === 'html' || kind === 'mermaid') expect(result.json<FilePreview>().content).toBe(bytes.toString());
      const raw = await ctx.app.inject({ url: `/files/${file.id}`, headers: { cookie: ctx.cookie } });
      expect(raw.rawPayload).toEqual(bytes); expect(raw.headers['content-disposition']).toContain('attachment;');
    }
    expect((await ctx.app.inject({ url: '/api/files/missing/preview', headers: { cookie: ctx.cookie } })).statusCode).toBe(404);
  } finally { await ctx.close(); }
});

it('bounds a large UTF-8 preview without misclassifying a split character and still verifies the unread tail', async () => {
  const ctx = await createTestApp();
  try {
    const bytes = Buffer.concat([Buffer.alloc(MAX_EDIT_BYTES - 1, 65), Buffer.from('中文原件尾部')]);
    const file = await ctx.files.putBuffer(bytes, 'large.txt', 'text/plain');
    const read = () => ctx.app.inject({ url: `/api/files/${file.id}/preview`, headers: { cookie: ctx.cookie } });
    const result = (await read()).json<FilePreview>();
    expect(result).toMatchObject({ kind: 'text', truncated: true });
    expect(result.content).toBe('A'.repeat(MAX_EDIT_BYTES - 1));
    expect(result.content).not.toContain('�'); expect((await ctx.files.readAll(file.id))!.buffer).toEqual(bytes);
    bytes[bytes.length - 1] = 0; await writeFile(ctx.files.resolvePath(file.id)!, bytes);
    expect((await read()).statusCode).toBe(409);
  } finally { await ctx.close(); }
});

it('isolates uploaded HTML to one expiring file capability without granting workspace or app access', async () => {
  const ctx = await createTestApp();
  try {
    const original = '<h1>上传页面</h1><script>document.body.dataset.ran="yes"</script><img src="/private.png">';
    const file = await ctx.files.putBuffer(Buffer.from(original), '../../input.html', 'text/html');
    const other = await ctx.files.putBuffer(Buffer.from('PRIVATE_OTHER_FILE'), 'private.txt', 'text/plain');
    const endpoint = `/api/files/${file.id}/html-preview`;
    expect((await ctx.app.inject({ method: 'POST', url: endpoint, payload: {} })).statusCode).toBe(401);
    expect((await ctx.app.inject({ method: 'POST', url: endpoint, headers: { cookie: ctx.cookie }, payload: { external: 'yes' } })).statusCode).toBe(400);
    const created = await ctx.app.inject({ method: 'POST', url: endpoint, headers: { cookie: ctx.cookie }, payload: {} });
    expect(created.statusCode, created.body).toBe(200);
    const { url, expiresAt } = created.json<{ url: string; expiresAt: number }>();
    expect(url).toMatch(/\/workspace-preview\/[A-Za-z0-9_-]+\/index.html$/);
    const page = await ctx.app.inject(url), prefix = url.slice(0, url.lastIndexOf('/') + 1);
    expect(page.statusCode).toBe(200); expect(page.headers['content-type']).toBe('text/html; charset=utf-8');
    expect(page.headers['content-security-policy']).toContain('sandbox allow-scripts');
    expect(page.headers['content-security-policy']).not.toMatch(/allow-same-origin| https:/);
    expect(page.headers['set-cookie']).toBeUndefined(); expect(page.body).toContain('<h1>上传页面</h1>');
    expect(page.body).toContain(`src="${prefix}private.png"`);
    for (const path of ['private.png', 'api/meta', `files/${other.id}`, '../index.html']) expect((await ctx.app.inject(prefix + path)).statusCode).not.toBe(200);
    const raw = await ctx.app.inject({ url: `/files/${file.id}`, headers: { cookie: ctx.cookie } });
    expect(raw.body).toBe(original); expect(raw.headers['content-disposition']).toContain('attachment;');
    const bad = await ctx.app.inject({ method: 'POST', url: `/api/files/${other.id}/html-preview`, headers: { cookie: ctx.cookie }, payload: {} });
    expect(bad.statusCode).toBe(400);
    const enabled = await ctx.app.inject({ method: 'POST', url: endpoint, headers: { cookie: ctx.cookie }, payload: { external: true } });
    expect((await ctx.app.inject(enabled.json().url)).headers['content-security-policy']).toContain(' https:');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(expiresAt + 1);
    try { expect((await ctx.app.inject(url)).statusCode).toBe(403); } finally { clock.mockRestore(); }
  } finally { await ctx.close(); }
});

import { createHash, randomBytes } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CHUNK_SIZE } from '../src/files.js';
import { createTestApp, type TestApp } from './helpers.js';

let ctx: TestApp;

beforeAll(async () => {
  ctx = await createTestApp();
});

afterAll(async () => {
  await ctx.close();
});

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

describe('A6-6f 可续传上传', () => {
  it('分块上传、断点续传、sha256 校验与不可变缓存头', async () => {
    const chunkSize = 1024 * 1024;
    const payload = randomBytes(chunkSize * 2);
    const digest = sha256(payload);

    const init = await ctx.app.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: { cookie: ctx.cookie },
      payload: { name: 'big.bin', size: payload.byteLength, sha256: digest, mime: 'application/octet-stream' },
    });
    expect(init.statusCode).toBe(200);
    const { uploadId, chunkSize: returnedChunk } = init.json() as { uploadId: string; chunkSize: number };
    expect(returnedChunk).toBe(chunkSize);

    // 第一块
    const first = await ctx.app.inject({
      method: 'PUT',
      url: `/api/uploads/${uploadId}/chunks/0`,
      headers: { cookie: ctx.cookie, 'content-type': 'application/octet-stream' },
      payload: payload.subarray(0, chunkSize),
    });
    expect(first.statusCode).toBe(200);

    // 模拟断网：查状态，只剩第一块
    const status = await ctx.app.inject({ method: 'GET', url: `/api/uploads/${uploadId}`, headers: { cookie: ctx.cookie } });
    expect((status.json() as { received: number[] }).received).toEqual([0]);

    // 续传第二块
    const second = await ctx.app.inject({
      method: 'PUT',
      url: `/api/uploads/${uploadId}/chunks/1`,
      headers: { cookie: ctx.cookie, 'content-type': 'application/octet-stream' },
      payload: payload.subarray(chunkSize),
    });
    expect(second.statusCode).toBe(200);

    const complete = await ctx.app.inject({
      method: 'POST',
      url: `/api/uploads/${uploadId}/complete`,
      headers: { cookie: ctx.cookie },
    });
    expect(complete.statusCode).toBe(200);
    const { fileId, url } = complete.json() as { fileId: string; url: string };
    expect(url).toBe(`/files/${fileId}`);

    const file = await ctx.app.inject({ method: 'GET', url, headers: { cookie: ctx.cookie } });
    expect(file.statusCode).toBe(200);
    expect(file.rawPayload.equals(payload)).toBe(true);
    expect(String(file.headers['cache-control'])).toContain('immutable');
    expect(String(file.headers['cache-control'])).toContain('private');
    expect(file.headers['etag']).toBe(`"${digest}"`);

    // 秒传：同样的 sha256 直接返回现成 fileId
    const again = await ctx.app.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: { cookie: ctx.cookie },
      payload: { name: 'big2.bin', size: payload.byteLength, sha256: digest, mime: 'application/octet-stream' },
    });
    const aliasId = (again.json() as { existingFileId?: string }).existingFileId!;
    expect(ctx.store.getFile(aliasId)).toMatchObject({ name: 'big2.bin', sha256: digest });
    expect(ctx.store.getFile(fileId)).toMatchObject({ name: 'big.bin', sha256: digest });
    expect(ctx.store.fileStorageUsage().stored).toBe(payload.length);

    // Range 请求
    const ranged = await ctx.app.inject({
      method: 'GET',
      url,
      headers: { cookie: ctx.cookie, range: 'bytes=0-15' },
    });
    expect(ranged.statusCode).toBe(206);
    expect(ranged.rawPayload.equals(payload.subarray(0, 16))).toBe(true);
    const suffix = await ctx.app.inject({ method: 'GET', url, headers: { cookie: ctx.cookie, range: 'bytes=-3' } });
    expect(suffix.statusCode).toBe(206);
    expect(suffix.headers['content-range']).toBe(`bytes ${payload.length - 3}-${payload.length - 1}/${payload.length}`);
    expect(suffix.rawPayload).toEqual(payload.subarray(-3));
    const openEnded = await ctx.app.inject({ method: 'GET', url, headers: { cookie: ctx.cookie, range: `bytes=${chunkSize}-` } });
    expect(openEnded.statusCode).toBe(206);
    expect(openEnded.rawPayload).toEqual(payload.subarray(chunkSize));
    const clamped = await ctx.app.inject({ method: 'GET', url, headers: { cookie: ctx.cookie, range: 'bytes=0-999999999' } });
    expect(clamped.statusCode).toBe(206);
    expect(clamped.rawPayload).toEqual(payload);
    const unsatisfiable = await ctx.app.inject({ method: 'GET', url, headers: { cookie: ctx.cookie, range: `bytes=${payload.length}-` } });
    expect(unsatisfiable.statusCode).toBe(416);
    expect(unsatisfiable.headers['content-range']).toBe(`bytes */${payload.length}`);
  });

  it('并发写入不同分片时合并全部 received 元数据', async () => {
    const payload = randomBytes(CHUNK_SIZE * 2);
    const init = await ctx.app.inject({ method: 'POST', url: '/api/uploads', headers: { cookie: ctx.cookie }, payload: {
      name: 'parallel.bin', size: payload.length, mime: 'application/octet-stream', sha256: sha256(payload),
    } });
    const { uploadId } = init.json() as { uploadId: string };
    const [first, second] = await Promise.all([0, 1].map(index => ctx.app.inject({
      method: 'PUT', url: `/api/uploads/${uploadId}/chunks/${index}`,
      headers: { cookie: ctx.cookie, 'content-type': 'application/octet-stream' },
      payload: payload.subarray(index * CHUNK_SIZE, (index + 1) * CHUNK_SIZE),
    })));
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    const status = await ctx.app.inject({ method: 'GET', url: `/api/uploads/${uploadId}`, headers: { cookie: ctx.cookie } });
    expect(status.json()).toMatchObject({ received: [0, 1], size: payload.length });
  });

  it('sha256 不匹配时拒绝', async () => {
    const payload = randomBytes(1024);
    const init = await ctx.app.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: { cookie: ctx.cookie },
      payload: { name: 'bad.bin', size: payload.byteLength, sha256: '0'.repeat(64), mime: 'application/octet-stream' },
    });
    const { uploadId } = init.json() as { uploadId: string };
    await ctx.app.inject({
      method: 'PUT',
      url: `/api/uploads/${uploadId}/chunks/0`,
      headers: { cookie: ctx.cookie, 'content-type': 'application/octet-stream' },
      payload,
    });
    const complete = await ctx.app.inject({
      method: 'POST',
      url: `/api/uploads/${uploadId}/complete`,
      headers: { cookie: ctx.cookie },
    });
    expect(complete.statusCode).toBe(400);
  });

  it('只返回经过完整 CAS 校验的单范围，并拒绝多范围请求', async () => {
    const payload = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');
    const file = await ctx.files.putBuffer(payload, 'range-fixture.bin', 'application/octet-stream');
    const url = `/files/${file.id}`;
    const first = await ctx.app.inject({ method: 'GET', url, headers: { cookie: ctx.cookie, range: 'bytes=2-7' } });
    expect(first.statusCode).toBe(206);
    expect(first.rawPayload).toEqual(payload.subarray(2, 8));
    expect(first.headers['content-range']).toBe(`bytes 2-7/${payload.length}`);
    expect(first.headers['content-length']).toBe('6');

    const multi = await ctx.app.inject({ method: 'GET', url, headers: { cookie: ctx.cookie, range: 'bytes=0-1,4-5' } });
    expect(multi.statusCode).toBe(416);
    expect(multi.headers['content-range']).toBe(`bytes */${payload.length}`);
    expect(multi.rawPayload).toHaveLength(0);
  });

  it('returns 416 for unsatisfiable ranges, including an empty CAS object', async () => {
    const payload = Buffer.from('range bounds');
    const file = await ctx.files.putBuffer(payload, 'bounds.bin', 'application/octet-stream');
    const outOfBounds = await ctx.app.inject({ method: 'GET', url: `/files/${file.id}`, headers: { cookie: ctx.cookie, range: `bytes=${payload.length}-` } });
    expect(outOfBounds.statusCode).toBe(416);
    expect(outOfBounds.headers['content-range']).toBe(`bytes */${payload.length}`);
    expect(outOfBounds.rawPayload).toHaveLength(0);

    const empty = await ctx.files.putBuffer(Buffer.alloc(0), 'empty-range.bin', 'application/octet-stream');
    const emptyRange = await ctx.app.inject({ method: 'GET', url: `/files/${empty.id}`, headers: { cookie: ctx.cookie, range: 'bytes=0-0' } });
    expect(emptyRange.statusCode).toBe(416);
    expect(emptyRange.headers['content-range']).toBe('bytes */0');
    expect(emptyRange.rawPayload).toHaveLength(0);
  });

  it('rejects a Range response after a same-size CAS overwrite', async () => {
    const payload = Buffer.from('trusted range bytes');
    const file = await ctx.files.putBuffer(payload, 'corrupt-range.bin', 'application/octet-stream');
    await writeFile(ctx.files.objectPath(file.sha256), Buffer.alloc(payload.length, 42));
    const response = await ctx.app.inject({ method: 'GET', url: `/files/${file.id}`, headers: { cookie: ctx.cookie, range: 'bytes=0-5' } });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ code: 'cas-corrupt' });
    const full = await ctx.app.inject({ method: 'GET', url: `/files/${file.id}`, headers: { cookie: ctx.cookie } });
    expect(full.statusCode).toBe(409);
    expect(full.json()).toMatchObject({ code: 'cas-corrupt' });
  });

  it('没有客户端 sha256 时由服务端完成校验并保存', async () => {
    const payload = Buffer.from('insecure-http-upload');
    const init = await ctx.app.inject({
      method: 'POST',
      url: '/api/uploads',
      headers: { cookie: ctx.cookie },
      payload: { name: 'fallback.txt', size: payload.byteLength, mime: 'text/plain' },
    });
    expect(init.statusCode).toBe(200);
    const { uploadId } = init.json() as { uploadId: string };
    await ctx.app.inject({
      method: 'PUT',
      url: `/api/uploads/${uploadId}/chunks/0`,
      headers: { cookie: ctx.cookie, 'content-type': 'application/octet-stream' },
      payload,
    });
    const complete = await ctx.app.inject({ method: 'POST', url: `/api/uploads/${uploadId}/complete`, headers: { cookie: ctx.cookie } });
    expect(complete.statusCode).toBe(200);
  });

  it('无 Cookie 访问上传与文件一律 401', async () => {
    const response = await ctx.app.inject({ method: 'GET', url: '/files/whatever' });
    expect(response.statusCode).toBe(401);
    const upload = await ctx.app.inject({ method: 'POST', url: '/api/uploads', payload: {} });
    expect(upload.statusCode).toBe(401);
  });
});

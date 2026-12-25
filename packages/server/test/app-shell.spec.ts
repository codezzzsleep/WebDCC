import { channel } from 'node:diagnostics_channel';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import type * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { SystemMetricsReader } from '../src/system-metrics.js';
import type * as processIdentity from '../src/process-identity.js';
import { ProviderRegistry } from '../src/providers.js';
import { createTestApp } from './helpers.js';

// The test store needs the current dispatcher's identity even for HTTP-only
// tests. Windows does not expose the Linux procfs used by captureProcess.
vi.mock('../src/process-identity.js', async importOriginal => {
  const actual = await importOriginal<typeof processIdentity>();
  if (process.platform !== 'win32') return actual;
  return { ...actual, captureProcess: (pid: number) => pid === process.pid
    ? { pid, bootId: 'test-boot', machineId: 'test-machine', startTicks: '1', profilePath: null } : undefined };
});

// These routes do not use a provider. Its Linux-only directory fsync
// prevents the test helper from starting on Windows.
if (process.platform === 'win32') vi.spyOn(ProviderRegistry.prototype, 'init').mockResolvedValue(undefined);

// Supply the Linux counters on every test platform. Keep real statfs and all
// other file operations, including the static build, on the normal code path.
const readProc = vi.hoisted(() => vi.fn<(path: string) => Promise<string>>());
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof fsPromises>();
  return {
    ...fs,
    readFile: (path: string, options: BufferEncoding) => typeof path === 'string' && path.startsWith('/proc/')
      ? readProc(path) : fs.readFile(path, options),
  };
});

it('only marks fingerprinted files from the Vite manifest immutable', async () => {
  const webDist = await mkdtemp(join(tmpdir(), 'wdcc-build-'));
  await mkdir(join(webDist, '.vite'));
  await mkdir(join(webDist, 'assets'));
  const entry = { file: 'assets/index-b_3AJ-8a.js', css: ['assets/site-xY24_B0a.css'], assets: ['assets/icon.svg', 'other-BB33aa44.js'] };
  await writeFile(join(webDist, '.vite', 'manifest.json'), JSON.stringify({ 'index.html': entry }));
  const immutable = [entry.file, ...entry.css];
  const mutable = ['index.html', 'sw.js', 'registerSW.js', 'workbox-abcd1234.js', 'manifest.webmanifest', 'assets/other-BB33aa44.js', 'assets/icon.svg'];
  for (const name of [...immutable, ...mutable, 'other-BB33aa44.js']) await writeFile(join(webDist, name), 'fixture');
  const ctx = await createTestApp({}, undefined, {}, { webDist });
  try {
    for (const name of [...immutable, ...mutable]) {
      const response = await ctx.app.inject('/' + name + '?v=1');
      expect(response.statusCode, name).toBe(200);
      expect(response.headers['cache-control'], name).toBe(immutable.includes(name) ? 'public, max-age=31536000, immutable' : 'no-store');
      expect(response.headers['x-content-type-options']).toBe('nosniff');
    }
    expect((await ctx.app.inject('/other-BB33aa44.js')).statusCode).toBe(401);
    const headers = { cookie: ctx.cookie };
    for (const url of ['/other-BB33aa44.js', '/assets/missing-ABCD1234.js', '/api/workspaces']) {
      const response = await ctx.app.inject({ url, headers });
      expect(response.headers['cache-control'], url).toBe('no-store');
    }
  } finally { await ctx.close(); await rm(webDist, { recursive: true, force: true }); }
});

it('shares one short metrics sample, retries failures and releases process instrumentation on close', async () => {
  const diagnostics = channel('webdcc.performance.v1');
  expect(diagnostics.hasSubscribers).toBe(false);
  const ctx = await createTestApp();
  try {
    const proc: Record<string, string> = {
      '/proc/stat': 'cpu  7 0 3 90 0',
      '/proc/meminfo': 'MemTotal: 4096 kB\nMemAvailable: 1024 kB',
      '/proc/net/dev': 'header\nheader\neth0: 10 0 0 0 0 0 0 0 20',
    };
    readProc.mockImplementation(async path => {
      if (!(path in proc)) throw new Error('Unexpected procfs read');
      return proc[path]!;
    });
    const reader = new SystemMetricsReader(ctx.dataDir);
    readProc.mockRejectedValueOnce(new Error('read failure'));
    await expect(reader.read()).rejects.toThrow('read failure');
    readProc.mockClear();
    const a = reader.read();
    expect(reader.read()).toBe(a);
    const sample = await a;
    expect(await reader.read()).toBe(sample);
    expect(readProc).toHaveBeenCalledTimes(3);
    await new Promise(resolve => setTimeout(resolve, 1050));
    expect(await reader.read()).not.toBe(sample);
    expect(readProc).toHaveBeenCalledTimes(6);

    const other = await createTestApp();
    try {
      diagnostics.publish({ durationMs: 5, bytes: 8, path: 'private', label: 'untrusted', id: 12345 });
    } finally { await other.close(); }
    expect(diagnostics.hasSubscribers).toBe(true);
    diagnostics.publish({ durationMs: 2, bytes: 1 });
    diagnostics.publish({ kind: 'ws-pressure', bufferedAmount: 512, queueLength: 3, pressureMs: 14 });
    for (const message of [null, 'ignored', { durationMs: -1, bytes: Infinity }, { durationMs: NaN, bytes: '9' },
      { get durationMs() { throw new Error('getter invoked'); } }, { id: 999 }, { bytes: Number.MAX_VALUE }]) diagnostics.publish(message);
    const response = await ctx.app.inject({ url: '/api/system/metrics', headers: { cookie: ctx.cookie } });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    const metrics = response.json();
    expect(metrics.performance).toEqual({
      count: 3, totalDurationMs: 7, maxDurationMs: 5, totalBytes: 9,
      maxBufferedBytes: 512, maxQueueLength: 3, maxPressureMs: 14,
    });
    expect(metrics.eventLoopDelay.meanMs).toBeGreaterThan(0);
    expect(metrics.eventLoopDelay.maxMs).toBeGreaterThan(0);
    expect(metrics.eventLoopDelay.p99Ms).toBeGreaterThan(0);
    expect(response.body).not.toMatch(/private|untrusted|eth0|\/proc/);
  } finally { await ctx.close(); }
  expect(diagnostics.hasSubscribers).toBe(false);
});

it('serves a current authenticated recovery shell and prevents HTML/worker HTTP caching', async () => {
  const webDist = await mkdtemp(join(tmpdir(), 'wdcc-shell-'));
  for (const [name, body] of Object.entries({ 'index.html': '<html><head></head><body>current-shell</body></html>', 'sw.js': '// worker', 'registerSW.js': '// legacy registration' })) await writeFile(join(webDist, name), body);
  const ctx = await createTestApp({}, undefined, {}, { webDist });
  try {
    expect((await ctx.app.inject('/api/app')).statusCode).toBe(401);
    const login = await ctx.app.inject(`/?token=${ctx.config.token}`);
    expect(login.statusCode).toBe(302);
    expect(login.headers['cache-control']).toBe('no-store');
    expect(login.headers['referrer-policy']).toBe('no-referrer');
    const to = '/new?w=workspace&agent=codex#</script><script>alert(1)</script>';
    const response = await ctx.app.inject({ url: `/api/app?to=${encodeURIComponent(to)}`, headers: { cookie: ctx.cookie } });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.headers['referrer-policy']).toBe('no-referrer');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    const nonce = response.body.match(/<script nonce="([^"]+)">window\.__wdccAppRecovery/)?.[1];
    expect(nonce).toBeTruthy();
    expect(response.headers['content-security-policy']).toContain(`script-src 'self' 'nonce-${nonce}'`);
    expect(response.body).toContain('current-shell');
    expect(response.body).toContain('window.__wdccAppRecovery');
    expect(response.body).toContain('\\u003c/script>');
    expect(response.body).not.toContain('</script><script>alert');
    for (const url of ['/', '/new?w=workspace', '/index.html', '/sw.js', '/registerSW.js']) {
      const found = await ctx.app.inject({ url, headers: { cookie: ctx.cookie } });
      expect(found.statusCode, `${url}: ${found.body}`).toBe(200);
      expect(found.headers['cache-control']).toBe('no-store');
      expect(found.headers['x-content-type-options']).toBe('nosniff');
      if (!url.endsWith('.js')) {
        expect(found.headers['content-security-policy']).toContain("frame-ancestors 'self'");
        expect(found.headers['content-security-policy']).toContain("object-src 'none'");
      }
    }
    for (const target of ['https://evil.invalid', '//evil.invalid', '/\\evil.invalid', '/new\nignored', '/api/app', '/api', '/new/../api/app', '/%61pi/app', '/api%2Fapp']) {
      const invalid = await ctx.app.inject({ url: `/api/app?to=${encodeURIComponent(target)}`, headers: { cookie: ctx.cookie } });
      expect(invalid.statusCode, target).toBe(400);
    }
    expect((await ctx.app.inject({ url: '/api/app?to=/new&to=//evil.invalid', headers: { cookie: ctx.cookie } })).statusCode).toBe(400);
  } finally { await ctx.close(); await rm(webDist, { recursive: true, force: true }); }
});

it('does not serve a recovery shell when no frontend is built', async () => {
  const ctx = await createTestApp();
  try { expect((await ctx.app.inject({ url: '/api/app', headers: { cookie: ctx.cookie } })).statusCode).toBe(404); }
  finally { await ctx.close(); }
});

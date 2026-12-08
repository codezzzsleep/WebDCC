import { execFile } from 'node:child_process';
import { rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { isolatedEnv } from '../src/test-isolation.js';

const run = promisify(execFile);

it('fences unexpected faults when a service wrapper imports start and unbinds on close', async () => {
  const { env, dirs } = isolatedEnv(process.env, 'wdcc-process-fault-entry');
  const entry = new URL('../src/main.ts', import.meta.url);
  const cwd = fileURLToPath(new URL('../../../', import.meta.url));
  const code = `
    import assert from 'node:assert/strict';
    import { setImmediate as turn } from 'node:timers/promises';
    import { start } from ${JSON.stringify(entry.href)};

    const events = ['uncaughtException', 'unhandledRejection'];
    const counts = () => events.map(event => process.listenerCount(event));
    const initial = counts();
    const server = await start();
    try {
      setImmediate(() => { throw new Error('synthetic callback fault'); });
      await turn();
      void Promise.reject(new Error('synthetic asynchronous fault'));
      await turn();
      const response = await fetch(new URL(server.url).origin, { headers: { connection: 'close' } });
      assert.equal(response.status, 401);
    } finally {
      await server.close();
    }
    assert.deepEqual(counts(), initial);
    process.stdout.write('survived process faults and released listeners\\n');
  `;

  try {
    const { stdout, stderr } = await run(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code], {
      cwd, timeout: 12_000, env: {
        ...env, WDCC_HOST: '127.0.0.1', WDCC_PORT: '0', WDCC_TEST_HOOKS: '1',
        WDCC_ENABLE_CODEX: '0', WDCC_ENABLE_CLAUDE: '0', WDCC_ENABLE_DSH: '0',
      },
    });
    expect(stdout).toContain('survived process faults and released listeners');
    expect(stderr).toMatch(/uncaughtException; fenced .*synthetic callback fault/s);
    expect(stderr).toMatch(/unhandledRejection; fenced .*synthetic asynchronous fault/s);
  } finally {
    await rm(dirs.root, { recursive: true, force: true });
  }
}, 15_000);

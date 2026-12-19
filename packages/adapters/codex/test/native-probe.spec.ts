import { expect, it } from 'vitest';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CodexAdapter } from '../src/adapter.js';

function probeCommand(body: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'wdcc-codex-probe-'));
  const script = join(directory, 'probe.mjs');
  writeFileSync(script, body);
  const wrapper = join(directory, 'probe.sh');
  writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
  chmodSync(wrapper, 0o755);
  return wrapper;
}

// 父进程立即退出，但分离的孙进程继承 stdout/stderr 并继续存活：
// 同步 spawnSync 会永远等待管道 EOF，主线程随之死锁。
const HANGING = `import { spawn } from 'node:child_process';
const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 30000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true });
child.unref();
process.exit(0);
`;

const VERSIONED = `process.stdout.write('codex-cli 0.172.0\\n');
process.exit(0);
`;

it('探测命令挂起且孙进程持有 stdio 时，probe 在超时内返回且不阻塞事件循环', async () => {
  const adapter = new CodexAdapter({ command: probeCommand(HANGING) });
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 10);
  const startedAt = Date.now();
  const result = await adapter.probe();
  const elapsed = Date.now() - startedAt;
  clearInterval(timer);
  expect(result.installed).toBe(false);
  expect(elapsed).toBeLessThan(8000);
  expect(ticks).toBeGreaterThan(10);
}, 20000);

it('正常探测仍返回版本并判定兼容', async () => {
  const adapter = new CodexAdapter({ command: probeCommand(VERSIONED) });
  await expect(adapter.probe()).resolves.toMatchObject({ installed: true, version: '0.172.0', compatible: true });
}, 20000);

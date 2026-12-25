import { expect, it } from 'vitest';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DshAdapter } from '../src/adapter.js';

function probeCommand(body: string): { command: string; home: string } {
  const directory = mkdtempSync(join(tmpdir(), 'wdcc-dsh-probe-'));
  const home = mkdtempSync(join(tmpdir(), 'wdcc-dsh-home-'));
  const script = join(directory, 'probe.mjs');
  writeFileSync(script, body);
  const wrapper = join(directory, process.platform === 'win32' ? 'probe.cmd' : 'probe.sh');
  if (process.platform === 'win32') writeFileSync(wrapper, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  else {
    writeFileSync(wrapper, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
    chmodSync(wrapper, 0o755);
  }
  return { command: wrapper, home };
}

const HANGING = `import { spawn } from 'node:child_process';
const child = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 30000)'], { stdio: ['ignore', 'inherit', 'inherit'], detached: true });
child.unref();
process.exit(0);
`;

const VERSIONED = `process.stdout.write('0.2.2-rc.5\\n');
process.exit(0);
`;

it('探测命令挂起且孙进程持有 stdio 时，probe 在超时内返回且不阻塞事件循环', async () => {
  const { command, home } = probeCommand(HANGING);
  const adapter = new DshAdapter({ command, env: { DSH_HOME: home } });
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
  const { command, home } = probeCommand(VERSIONED);
  const adapter = new DshAdapter({ command, env: { DSH_HOME: home } });
  await expect(adapter.probe()).resolves.toMatchObject({ installed: true, version: '0.2.2-rc.5', compatible: true });
}, 20000);

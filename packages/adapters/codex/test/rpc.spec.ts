import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { JsonRpcStdio, type StartOptions } from '../src/rpc.js';

const program = `
const rl = require('node:readline').createInterface({ input: process.stdin });
const send = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
rl.on('line', line => {
  const frame = JSON.parse(line);
  if (frame.method === 'string/request') send({ id: 'native-A', method: 'native/request', params: {} });
  if (frame.method === 'tick') send({ method: 'tick', params: {} });
  if (frame.method) send({ id: frame.id, result: frame.params });
  else if (frame.id === 'native-A') send({ method: 'observedReply', params: frame });
});`;

// Control the OS event ordering independently of the real readline parser.
function controlledChild(options: Partial<StartOptions> = {}) {
  const child = Object.assign(new EventEmitter(), {
    pid: 42, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill: vi.fn(() => true),
  });
  const rpc = Reflect.construct(JsonRpcStdio, [child, { command: 'fixture', ...options }]) as JsonRpcStdio;
  return { child, rpc };
}

describe('NP-02 RPC lifecycle', () => {
  it('stops admission at exit but drains split replies and the final line before publishing closure', async () => {
    const order: unknown[] = [];
    const { rpc, child } = controlledChild({
      onFrame: (dir, frame) => { if (dir === 'in') order.push(frame); },
      onExit: () => order.push('closed'),
    });
    const response = rpc.request('command/exec', {}, 0);
    const unresolved = expect(rpc.request('never', {}, 0)).rejects.toMatchObject({ code: 'uncertain' });
    const notifications = rpc.collectUntil(frame => frame['method'] === 'last');
    child.stdout.write('{"method":"first"}\n{"id":1,"res');
    child.emit('exit', 0, null);
    const drained = rpc.kill();
    expect(rpc.isClosed).toBe(true);
    await expect(rpc.request('late')).rejects.toThrow('closed');
    await expect(rpc.waitForNotification(() => true)).rejects.toThrow('closed');
    expect(() => rpc.notify('late')).toThrow('closed');
    expect(rpc.resourceCounts).toMatchObject({ pending: 2, waiters: 1 });
    child.stdin.emit('error', new Error('late EPIPE'));
    child.stdout.end('ult":"ok"}\n{"method":"last"}');
    await Promise.all([drained, unresolved, expect(response).resolves.toBe('ok'),
      expect(notifications).resolves.toEqual([{ method: 'first' }, { method: 'last' }])]);
    expect(order).toEqual([{ method: 'first' }, { id: 1, result: 'ok' }, { method: 'last' }, 'closed']);
    expect(child.kill).not.toHaveBeenCalled();
    expect(rpc.resourceCounts).toMatchObject({ pending: 0, waiters: 0, listeners: 0 });
  });

  it('recognizes EOF before exit without waiting for the drain deadline', async () => {
    const onExit = vi.fn();
    const { rpc, child } = controlledChild({ onExit });
    const end = once(child.stdout, 'end');
    child.stdout.end('{"method":"last"}');
    await end;
    child.emit('exit', 0, null);
    expect(onExit).toHaveBeenCalledOnce();
    await rpc.kill();
  });

  it('bounds exit drain when a descendant holds the stdout pipe open', async () => {
    vi.useFakeTimers();
    try {
      const onExit = vi.fn();
      const { rpc, child } = controlledChild({ onExit });
      const pending = expect(rpc.request('command/exec', {}, 0)).rejects.toThrow('排空超时');
      child.emit('exit', 1, null);
      expect(onExit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1000);
      await Promise.all([pending, rpc.kill()]);
      expect(child.stdout.destroyed).toBe(true);
      expect(onExit).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it.each(['event', 'callback', 'throw'])('settles timeout-free work and waiters on stdin failure via %s', async mode => {
    const onTransportFailure = vi.fn();
    const { child, rpc } = controlledChild({ onTransportFailure });
    const failure = new Error('EPIPE');
    const pending = expect(rpc.request('command/exec', {}, 0)).rejects.toMatchObject({ code: 'uncertain', cause: failure });
    const notification = expect(rpc.waitForNotification(() => false)).rejects.toThrow('EPIPE');
    if (mode === 'event') child.stdin.emit('error', failure);
    else {
      vi.spyOn(child.stdin, 'write').mockImplementationOnce((_chunk, callback) => {
        if (mode === 'throw') throw failure;
        if (typeof callback === 'function') callback(failure);
        return false;
      });
      await expect(rpc.request('other')).rejects.toThrow('EPIPE');
    }
    child.stdin.emit('error', failure);
    child.emit('exit', 1, null);
    await Promise.all([pending, notification, rpc.kill()]);
    expect(onTransportFailure).toHaveBeenCalledOnce();
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    expect(rpc.resourceCounts).toMatchObject({ pending: 0, listeners: 0, waiters: 0 });
  });

  it('shares the exit drain across callers, propagates signal errors and permits a retry', async () => {
    const { child, rpc } = controlledChild();
    const first = rpc.kill();
    child.emit('error', new Error('signal rejected'));
    await expect(first).rejects.toThrow('signal rejected');
    expect(child.listenerCount('exit')).toBe(1);
    const done = vi.fn();
    const retry = Promise.all([rpc.kill(), rpc.kill()]).then(done);
    child.emit('exit', null, 'SIGKILL');
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    child.stdout.end();
    await retry;
    expect(child.kill).toHaveBeenCalledTimes(2);
    expect(child.listenerCount('exit')).toBe(0);
  });

  it('preserves string request IDs, bounds diagnostics and removes temporary listeners', async () => {
    const rpc = JsonRpcStdio.start({ command: process.execPath, args: ['-e', program], maxFrames: 2 });
    try {
      const dispose = rpc.onServerRequest(() => ({ answer: 'yes' }));
      const reply = rpc.waitForNotification(frame => frame['method'] === 'observedReply', 2000);
      await rpc.request('string/request', {});
      expect((await reply)['params']).toEqual({ id: 'native-A', result: { answer: 'yes' } });
      expect(rpc.resourceCounts).toMatchObject({ pending: 0, listeners: 1, waiters: 0, frames: 2 });
      dispose();
      const timedOut = rpc.waitForNotification(() => false, 10);
      await expect(timedOut).rejects.toThrow('超时');
      expect(rpc.resourceCounts).toMatchObject({ listeners: 0, waiters: 0 });
    } finally { await rpc.kill(); }
    expect(rpc.resourceCounts).toMatchObject({ pending: 0, listeners: 0, waiters: 0 });
    await expect(rpc.request('closed', {})).rejects.toThrow('closed');
    expect(() => rpc.respond('native-A', {})).toThrow('closed');
  });

  it('rejects waiters and pending requests when spawning fails and retains no diagnostic frames by default', async () => {
    const rpc = JsonRpcStdio.start({ command: '/missing-webdcc-test-binary' });
    const request = rpc.request('initialize', {});
    const notification = rpc.waitForNotification(() => false);
    await Promise.all([expect(request).rejects.toThrow('无法启动'), expect(notification).rejects.toThrow('无法启动')]);
    expect(rpc.isClosed).toBe(true);
    expect(rpc.resourceCounts).toEqual({ pending: 0, listeners: 0, waiters: 0, frames: 0 });
  });

  it('NP-04 a closed RPC channel cannot release a live writer that ignores SIGTERM', async () => {
    const rpc = JsonRpcStdio.start({ command: process.execPath, args: ['-e', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000);process.stdout.write(JSON.stringify({method:'ready'})+'\\n');"],
      onFrame: direction => direction !== 'out' });
    try {
      await rpc.waitForNotification(frame => frame['method'] === 'ready', 2000);
      // Windows always terminates a process on SIGTERM. Simulate the same
      // uncooperative writer there, then exercise a real SIGKILL and exit.
      if (process.platform === 'win32') vi.spyOn(rpc.child, 'kill').mockReturnValueOnce(true);
      await expect(rpc.request('denied', {})).rejects.toMatchObject({ code: 'uncertain' });
      expect(rpc.isClosed).toBe(true);
      expect(rpc.child.exitCode).toBeNull();
      await Promise.all([rpc.kill(), rpc.kill()]);
      expect(rpc.child.signalCode).toBe('SIGKILL');
      expect(rpc.resourceCounts).toMatchObject({ pending: 0, listeners: 0, waiters: 0 });
    } finally { rpc.child.kill('SIGKILL'); }
  });
});

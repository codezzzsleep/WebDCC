import { useEffect, useRef, useState } from 'react';
import type { NativeJobOutput, NativeJobView } from '@webdcc/protocol';
import { api } from '../lib/api.js';
const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const statuses: Record<NativeJobView['status'], string> = { running: '运行中', stopping: '正在停止', completed: '已完成', failed: '失败', killed: '已终止' };

function JobLog({ sessionId, job, hostFingerprint }: { sessionId: string; job: NativeJobView; hostFingerprint: string }): React.ReactElement {
  const [page, setPage] = useState<NativeJobOutput>();
  const [text, setText] = useState('');
  const [gap, setGap] = useState(false);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const cursor = useRef<number | undefined>(undefined);
  useEffect(() => {
    let active = true; let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async (): Promise<void> => {
      if (!active || document.visibilityState === 'hidden') { if (active) timer = setTimeout(() => void read(), 2000); return; }
      try {
        const value = await api.nativeJobOutput(sessionId, job.id, hostFingerprint, cursor.current);
        if (!active) return;
        if (value.job.id !== job.id || value.hostFingerprint !== hostFingerprint) throw new Error('原生任务日志身份已变化');
        if (value.next !== undefined) cursor.current = value.next;
        const appended = value.chunks.map(chunk => `${chunk.gapBefore ? '\n[原生日志存在缺口]\n' : ''}${chunk.channel === 'stderr' ? '[stderr] ' : ''}${chunk.text}`).join('');
        setText(previous => {
          const combined = previous + appended;
          // A view window is independent of the native byte cursor.
          const start = Math.max(0, combined.length - 256 * 1024);
          return combined.slice(start > 0 && /[\uDC00-\uDFFF]/.test(combined[start]!) ? start + 1 : start);
        });
        setGap(previous => previous || value.lossy === true || value.chunks.some(chunk => chunk.gapBefore === true));
        setPage(value); setError('');
        if (!value.drained) timer = setTimeout(() => void read(), appended.length > 0 ? 100 : 2000);
      } catch (failure) { if (active) setError(failure instanceof Error ? failure.message : String(failure)); }
    };
    void read();
    return () => { active = false; clearTimeout(timer); };
  }, [sessionId, job.id, hostFingerprint, refresh]);
  const current = page?.job ?? job;
  return <div>
    <p role="status">{statuses[current.status] ?? current.status}{page?.drained ? ' · 原生输出已读完' : ''}</p>
    {current.progress ? <p>{current.progress}</p> : null}{current.detail ? <p>{current.detail}</p> : null}
    {gap ? <p role="status">原生保留范围内有日志缺失。</p> : null}
    <p>本页保留最近 256 Ki 字符；继续读取使用原生字节偏移 {cursor.current ?? '尚未提供'}。</p>
    {error ? <p role="alert">{error}。已读日志保留，读取已暂停。</p> : null}
    <button type="button" className="btn" onClick={() => setRefresh(value => value + 1)}>从当前偏移重新读取</button>
    <pre className="output" aria-label="原生任务日志">{text || '原生尚未返回日志输出。'}</pre>
    {current.output?.spillPaths?.length ? <details><summary>原生提供的完整日志路径</summary><ul>{current.output.spillPaths.map(path => <li key={path}><code>{path}</code></li>)}</ul></details> : null}
  </div>;
}

export function DshJobs({ sessionId, jobs, host }: { sessionId: string; jobs: unknown; host: unknown }): React.ReactElement {
  const [selected, setSelected] = useState<string>();
  const [opened, setOpened] = useState(false);
  const rows = object(jobs); const identity = object(host)['fingerprint'];
  const items = Array.isArray(rows['jobs']) ? rows['jobs'].filter((value): value is NativeJobView => {
    const row = object(value); return typeof row['id'] === 'string' && typeof row['label'] === 'string' && typeof row['status'] === 'string';
  }) : [];
  return <details onToggle={event => { if (event.target === event.currentTarget) setOpened(event.currentTarget.open); }}><summary>DSH 原生任务与日志</summary>
    {rows['unavailable'] === true ? <p>原生任务目录不可用，请重新读取原生能力。</p> : items.length === 0 ? <p>当前原生会话没有可见任务。</p> : items.map(job => <details key={job.id} open={selected === job.id}
      onToggle={event => { if (event.currentTarget.open) setSelected(job.id); else setSelected(current => current === job.id ? undefined : current); }}>
      <summary>{job.label} · {statuses[job.status] ?? job.status}</summary>
      {opened && selected === job.id && typeof identity === 'string' ? <JobLog key={`${identity}:${job.id}`} sessionId={sessionId} job={job} hostFingerprint={identity} /> : null}
      {typeof identity !== 'string' ? <p>Host 身份未确认，日志读取暂不可用。</p> : null}
    </details>)}
  </details>;
}

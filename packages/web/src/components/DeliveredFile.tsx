import { useEffect, useRef, useState } from 'react';
import type { ArtifactFileObservation } from '@webdcc/protocol';
import { api } from '../lib/api.js';
import { FileEditor } from './FileEditor.js';

export function DeliveredFile({ sessionId, workspaceId, seq, path, onHandoff, onExitDisplay, toolbarStart, toolbarEnd }: {
  sessionId: string; workspaceId: string; seq: number; path: string; onHandoff: (text: string) => void; onExitDisplay: () => void;
  toolbarStart?: React.ReactNode; toolbarEnd?: React.ReactNode;
}): React.ReactElement {
  const [observation, setObservation] = useState<ArtifactFileObservation>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [changed, setChanged] = useState(false);
  const operation = useRef<AbortController | undefined>(undefined);
  const read = async (signal: AbortSignal): Promise<void> => {
    const next = await api.artifactFile(sessionId, seq, path, signal);
    if (signal.aborted) return;
    if (next.sessionId !== sessionId || next.workspaceId !== workspaceId || next.seq !== seq || next.path !== path) throw new Error('成果来源不匹配，请重新打开。');
    setObservation(next);
  };
  const refresh = (): void => {
    operation.current?.abort();
    const controller = new AbortController(); operation.current = controller;
    setBusy(true); setError(''); setChanged(false);
    void read(controller.signal).catch(cause => {
      if (!controller.signal.aborted) { setObservation(undefined); setError(String(cause)); }
    }).finally(() => { if (!controller.signal.aborted) setBusy(false); });
  };
  useEffect(() => { refresh(); return () => operation.current?.abort(); }, [sessionId, workspaceId, seq, path]);
  const handoff = async (): Promise<void> => {
    const version = observation?.file?.version;
    if (busy || !version) return;
    operation.current?.abort();
    const controller = new AbortController(); operation.current = controller;
    setBusy(true); setError('');
    try {
      const result = await api.continueArtifactFile(sessionId, seq, path, version, controller.signal);
      if (!controller.signal.aborted) onHandoff(`来源服务器：${window.location.origin}\n${result.text}`);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if ((cause as { status?: number }).status === 409) {
        try {
          await read(controller.signal);
          if (!controller.signal.aborted) { setChanged(true); setError('文件已变化。请核对当前内容，再确认继续修改。'); }
        } catch (readError) {
          if (!controller.signal.aborted) { setObservation(undefined); setError(`重新核对失败：${String(readError)}`); }
        }
      } else setError(cause instanceof Error ? cause.message : String(cause));
    } finally { if (!controller.signal.aborted) setBusy(false); }
  };
  const statusText = busy ? '正在核对当前文件…' : observation?.status === 'available' ? '当前工作区文件可读取' : observation?.status === 'missing' ? '当前工作区找不到这份成果' : '尚未确认文件可读取';
  const details = <div className="delivered-file-more-content">
    {observation ? <p>核对于 {new Date(observation.observedAt).toLocaleString()} · 打开的是工作区当前文件</p> : null}
    {observation?.reason ? <p>{observation.reason}</p> : null}
    {observation?.file ? <p>{observation.file.size} 字节{observation.file.version ? <> · SHA-256 <code>{observation.file.version}</code></> : ' · 文件超过完整读取上限，暂不能核对内容版本。'}</p> : null}
    <div className="row-actions">
      <button type="button" className="btn small" disabled={busy} onClick={refresh}>重新核对</button>
      <button type="button" className="btn primary small" disabled={busy || observation?.status !== 'available' || !observation.file?.version} onClick={() => void handoff()}>{changed ? '按当前版本继续修改' : '继续修改'}</button>
    </div>
  </div>;
  return <section className="delivered-file" data-testid="delivered-file">
    {observation?.status === 'available' && observation.file ? <>
      <FileEditor workspaceId={workspaceId} initial={observation.file} onExitDisplay={onExitDisplay}
        toolbarStart={toolbarStart} toolbarEnd={toolbarEnd}
        toolbarStatus={<span className="file-delivery-status" role="status" aria-label={statusText}>{busy ? '核对中' : '可读取'}</span>}
        toolbarDetails={details} />
      {error ? <p className="status-failed delivered-file-error" role="alert">{error}</p> : null}
    </> : <div className="delivered-file-status">
      {toolbarStart}
      <p role="status" title={statusText}>{statusText}</p>
      <span className="spacer" />
      <details className="delivered-file-more">
        <summary className="btn small">更多</summary>
        {details}
      </details>
      {toolbarEnd}
      {error ? <p className="status-failed" role="alert">{error}</p> : null}
    </div>}
  </section>;
}

import { useEffect, useId, useRef, useState } from 'react';
import type { ArtifactFileObservation } from '@webdcc/protocol';
import { api } from '../lib/api.js';
import { FileEditor } from './FileEditor.js';

type DeliveredFileProps = {
  sessionId: string; workspaceId: string; seq: number; path: string; onHandoff: (text: string) => void;
};

export function DeliveredFile(props: DeliveredFileProps): React.ReactElement {
  return <DeliveredFileContent key={JSON.stringify([props.sessionId, props.workspaceId, props.seq, props.path])} {...props} />;
}

function DeliveredFileContent({ sessionId, workspaceId, seq, path, onHandoff }: DeliveredFileProps): React.ReactElement {
  const statusId = useId(), unavailableId = useId();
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
      if (!controller.signal.aborted) { setObservation(undefined); setError(cause instanceof Error ? cause.message : String(cause)); }
    }).finally(() => { if (!controller.signal.aborted) setBusy(false); });
  };
  useEffect(() => { refresh(); return () => operation.current?.abort(); }, [sessionId, workspaceId, seq, path]);
  const handoff = async (): Promise<void> => {
    const version = observation?.file?.version;
    if (busy || observation?.status !== 'available' || !version) return;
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
  const statusText = busy
    ? '正在核对当前文件…'
    : observation?.status === 'available'
      ? '当前工作区文件可读取'
      : observation?.status === 'missing'
        ? '当前工作区找不到这份成果'
        : '尚未确认文件可读取';
  const needsAttention = Boolean(error) || changed || observation?.status === 'missing';
  return <section className="delivered-file" data-testid="delivered-file" aria-label={`${path} 成果文件`} style={{ maxWidth: '100%', overflowWrap: 'anywhere' }}>
    <details className="delivered-file-status" open={needsAttention || undefined}>
      <summary className="delivered-file-summary">
        <span id={statusId} role="status">{statusText}</span>
        {observation?.file?.truncated ? <span className="muted"> · 预览仅显示部分内容</span> : null}
      </summary>
      <div className="delivered-file-details-body">
        {observation ? <small>核对于 {new Date(observation.observedAt).toLocaleString()} · 打开的是工作区当前文件</small> : null}
        {observation?.reason ? <p>{observation.reason}</p> : null}
        {observation?.file?.truncated ? <p className="muted">文件较大，预览仅显示部分内容；下载可读取完整文件。</p> : null}
        {observation?.status === 'available' && !observation.file?.version ? <p id={unavailableId}>无法核对完整内容版本，暂不能继续修改。</p> : null}
        {observation?.file ? <div className="delivered-file-meta">
          <span>{observation.file.size === undefined ? '文件大小未知' : `${observation.file.size} 字节`}</span>
          {observation.file.version ? <code>SHA-256 {observation.file.version}</code> : <p>文件超过完整读取上限，暂不能核对内容版本。</p>}
        </div> : null}
      </div>
    </details>
    <div className="row-actions delivered-file-actions">
      <button type="button" className="btn small" disabled={busy} onClick={refresh}>重新核对</button>
      <button type="button" className="btn primary small" aria-describedby={observation?.status === 'available' && !observation.file?.version ? unavailableId : statusId} disabled={busy || observation?.status !== 'available' || !observation.file?.version} onClick={() => void handoff()}>{changed ? '按当前版本继续修改' : '继续修改'}</button>
    </div>
    {error ? <p className="status-failed delivered-file-error" role="alert">{error}</p> : null}
    {observation?.status === 'available' && observation.file ? <FileEditor key={`${workspaceId}:${observation.file.path}`} workspaceId={workspaceId} initial={observation.file} /> : null}
  </section>;
}

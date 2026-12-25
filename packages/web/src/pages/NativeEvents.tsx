import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import type { NativeEnvelopeDetail, NativeEnvelopeSummary, NativeOwnerDto, StoredEvent } from '@webdcc/protocol';
import { api } from '../lib/api.js';
import { NativeRecovery } from '../components/NativeRecovery.js';

const disposition: Record<string, string> = { accepted: '已处理', observed: '已接收', 'outgoing-attempt': '提交请求',
  'stale-owner': '旧实例记录', 'stale-generation': '旧代际已忽略', 'source-mismatch': '其他实例已忽略',
  'duplicate-projection': '重复记录已过滤', unowned: '未关联运行实例' };
const ROW_WINDOW_SIZE = 200;

export function NativeEventsPage({ initialSessionId = '', initialEnvelopeId }: { initialSessionId?: string; initialEnvelopeId?: number }): React.ReactElement {
  const [sessionId, setSessionId] = useState(initialSessionId);
  const [filter, setFilter] = useState(initialSessionId);
  const [records, setRecords] = useState<NativeEnvelopeSummary[]>([]);
  const [next, setNext] = useState(0);
  const [detail, setDetail] = useState<NativeEnvelopeDetail>();
  const [owner, setOwner] = useState<NativeOwnerDto | null>(null);
  const [sequence, setSequence] = useState('');
  const [webEvent, setWebEvent] = useState<StoredEvent>();
  const [error, setError] = useState('');
  const [ownerError, setOwnerError] = useState('');
  const [busy, setBusy] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [locating, setLocating] = useState(false);
  const [rowWindowStart, setRowWindowStart] = useState(0);
  const [revision, setRevision] = useState(0);
  const detailRequest = useRef(0);
  const pageRequest = useRef(0);
  useEffect(() => { setSessionId(initialSessionId); setFilter(initialSessionId); }, [initialSessionId]);
  useEffect(() => {
    pageRequest.current++; detailRequest.current++;
    const request = pageRequest.current;
    let cancelled = false;
    setBusy(true); setError(''); setOwnerError(''); setDetailLoading(false); setLocating(false); setRecords([]); setNext(0); setRowWindowStart(0); setDetail(undefined); setOwner(null); setWebEvent(undefined);
    void Promise.allSettled([api.nativeEvents(filter), filter ? api.runtime(filter) : Promise.resolve({ owner: null })])
      .then(([pageResult, runtimeResult]) => {
        if (cancelled || request !== pageRequest.current) return;
        if (pageResult.status === 'fulfilled') { setRecords(pageResult.value.records); setNext(pageResult.value.next); }
        else setError(pageResult.reason instanceof Error ? pageResult.reason.message : String(pageResult.reason));
        if (runtimeResult.status === 'fulfilled') setOwner(runtimeResult.value.owner);
        else setOwnerError(runtimeResult.reason instanceof Error ? runtimeResult.reason.message : String(runtimeResult.reason));
      })
      .finally(() => { if (!cancelled && request === pageRequest.current) setBusy(false); });
    return () => { cancelled = true; pageRequest.current++; detailRequest.current++; };
  }, [filter, revision]);
  useEffect(() => {
    if (!initialSessionId || filter !== initialSessionId || initialEnvelopeId === undefined) return;
    const request = ++detailRequest.current;
    setDetailLoading(true); setDetail(undefined);
    void api.nativeEvent(initialEnvelopeId).then(value => {
      if (request !== detailRequest.current) return;
      if (value.sessionId === filter && value.id === initialEnvelopeId) setDetail(value);
      else setError('未找到对应会话的原生记录。');
    }).catch(() => { if (request === detailRequest.current) setError('暂时无法读取对应的原生记录。'); })
      .finally(() => { if (request === detailRequest.current) setDetailLoading(false); });
    return () => { detailRequest.current++; };
  }, [filter, initialSessionId, initialEnvelopeId, revision]);
  const show = async (id: number): Promise<void> => {
    if (detailLoading) return;
    const request = ++detailRequest.current;
    setLocating(false); setDetail(undefined); setWebEvent(undefined); setError(''); setDetailLoading(true);
    try { const value = await api.nativeEvent(id); if (request === detailRequest.current) setDetail(value); }
    catch (failure) { if (request === detailRequest.current) setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { if (request === detailRequest.current) setDetailLoading(false); }
  };
  const firstRenderedRecord = Math.min(rowWindowStart, Math.max(records.length - ROW_WINDOW_SIZE, 0));
  const renderedRecords = useMemo(() => records.slice(firstRenderedRecord, firstRenderedRecord + ROW_WINDOW_SIZE), [firstRenderedRecord, records]);
  const detailJson = useMemo(() => detail === undefined ? '' : JSON.stringify(detail, null, 2), [detail]);
  const ownerJson = useMemo(() => owner === null ? '' : JSON.stringify(owner, null, 2), [owner]);
  const webEventJson = useMemo(() => webEvent === undefined ? '' : JSON.stringify(webEvent, null, 2), [webEvent]);
  const more = async (): Promise<void> => {
    if (busy || next === 0) return;
    const request = pageRequest.current;
    setBusy(true);
    try { const page = await api.nativeEvents(filter, next); if (request === pageRequest.current) { setRecords(previous => [...previous, ...page.records]); setNext(page.next); } }
    catch (failure) { if (request === pageRequest.current) setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { if (request === pageRequest.current) setBusy(false); }
  };
  const locate = async (): Promise<void> => {
    if (locating || !filter || !/^\d+$/.test(sequence) || Number(sequence) < 1) return;
    const request = ++detailRequest.current;
    setLocating(true); setDetailLoading(false); setDetail(undefined); setWebEvent(undefined); setError('');
    try { const value = await api.eventEvidence(filter, Number(sequence)); if (request === detailRequest.current) { setWebEvent(value.event); setDetail(value.envelope ?? undefined); } }
    catch (failure) { if (request === detailRequest.current) setError(failure instanceof Error ? failure.message : String(failure)); }
    finally { if (request === detailRequest.current) setLocating(false); }
  };
  return <main className="main native-events-page"><div className="settings"><div className="settings-inner">
    <Link to="/settings/diagnostics" className="btn small ghost">返回诊断与排查</Link>
    <h1>原生记录</h1>
    <p>排查报错、执行状态或历史同步问题时，在这里查看 Harness 的后台请求和返回事件。敏感内容会被省略；缺少原始记录时会保留缺失状态。</p>
    <form onSubmit={event => { event.preventDefault(); if (busy) return; setFilter(sessionId.trim()); setRevision(value => value + 1); }} style={{ display: 'flex', gap: 8 }}>
      <input className="text-input" aria-label="会话 ID" placeholder="会话 ID，留空查看全部" value={sessionId} onChange={event => setSessionId(event.target.value)} />
      <button className="btn" disabled={busy} type="submit">刷新</button>
    </form>
    <div style={{ display: 'flex', gap: 8, marginTop: 8 }}><input className="text-input" aria-label="Web 事件序号" inputMode="numeric" value={sequence} onChange={event => setSequence(event.target.value)} placeholder="Web 事件序号" />
      <button className="btn" disabled={locating || !filter || !/^\d+$/.test(sequence) || Number(sequence) < 1} onClick={() => { void locate(); }}>{locating ? '正在定位…' : '定位事件'}</button></div>
    {webEvent === undefined ? null : <section aria-label="Web 事件详情"><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{webEventJson}</pre>
      {detail === undefined ? <p>未关联原生信封。本地生成事件和旧版本记录可能没有原始接口证据。</p> : null}</section>}
    {owner === null ? null : <details><summary>运行实例：{owner.state}</summary><pre>{ownerJson}</pre><p>此记录仅覆盖 WebDCC 管理的连接。外部原生客户端由原生系统仲裁。</p></details>}
    {filter && owner === null && !ownerError && !busy ? <p className="muted">此会话当前没有可显示的 WebDCC 运行实例。</p> : null}
    {ownerError ? <p role="alert">运行实例状态读取失败：{ownerError}</p> : null}
    {filter ? <NativeRecovery key={filter} sessionId={filter} refreshRevision={revision} onApplied={() => setRevision(value => value + 1)} /> : null}
    {error ? <p role="alert">{error}</p> : null}
    {detailLoading ? <p role="status">正在读取记录详情…</p> : null}
    {detail === undefined ? null : <section aria-label="记录详情"><h2>记录 {detail.id}</h2>
      {detail.readRedacted ? <p role="status">以下内容已按当前规则再次脱敏。</p> : null}
      {detail.payloadCoverage === 'restricted' ? <p>敏感内容已省略。</p> : detail.payloadCoverage === 'oversize' ? <p>内容超过记录限额，原始接口证据不完整。</p> : detail.payloadCoverage === 'unavailable' ? <p>原始正文不可用，保留安全元数据与覆盖缺失标记。</p> : null}
      {detail.rawEnvelopeId === null ? detail.source === 'mapping' ? <p>没有关联的原始接口记录。</p> : null : <button className="btn" onClick={() => { void show(detail.rawEnvelopeId!); }}>查看原始接口记录</button>}
      <pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{detailJson}</pre>
    </section>}
    {busy ? <p role="status">正在读取…</p> : null}
    <div style={{ overflowX: 'auto', maxWidth: '100%' }}><table style={{ minWidth: 560 }}><thead><tr><th>ID</th><th>接口</th><th>来源</th><th>状态</th><th>代际</th></tr></thead>
      <tbody>{renderedRecords.map(record => <tr key={record.id}><td><button className="btn" onClick={() => { void show(record.id); }}>{record.id}</button></td>
        <td>{record.channel}</td><td>{record.source === 'transport' ? '原始接口' : '适配记录'}</td><td>{disposition[record.disposition] ?? record.disposition}</td><td>{record.generation ?? '未记录'}</td></tr>)}</tbody></table>
    </div>
    {records.length > ROW_WINDOW_SIZE ? <div className="row-actions" role="navigation" aria-label="原生记录显示窗口"><button type="button" className="btn small" disabled={firstRenderedRecord === 0} onClick={() => setRowWindowStart(Math.max(0, firstRenderedRecord - ROW_WINDOW_SIZE))}>较新的记录</button><span className="muted">显示 {firstRenderedRecord + 1}–{Math.min(firstRenderedRecord + ROW_WINDOW_SIZE, records.length)} / {records.length}</span><button type="button" className="btn small" disabled={firstRenderedRecord + ROW_WINDOW_SIZE >= records.length} onClick={() => setRowWindowStart(firstRenderedRecord + ROW_WINDOW_SIZE)}>较旧的记录</button></div> : null}
    {records.length === 0 && !busy && !error ? <p>没有记录。旧版本的事件可能没有原始接口证据。</p> : null}
    {records.length === 0 && !busy && error ? <p className="muted">读取失败，因此无法判断是否存在记录。</p> : null}
    {error && records.length === 0 ? <button type="button" className="btn small" disabled={busy} onClick={() => setRevision(value => value + 1)}>重试读取记录</button> : null}
    <button className="btn" disabled={busy || records.length === 0 || next === 0} onClick={() => { void more(); }}>下一页</button>
  </div></div></main>;
}

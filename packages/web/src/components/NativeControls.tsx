import { randomUuid } from '../lib/uuid.js';
import { useEffect, useRef, useState } from 'react';
import { isClaudeQueryConfiguration, type AgentId, type ClaudeConfigurationRecovery, type NativeActionReceipt, type NativeActionResponse, type NativeControlSnapshot } from '@webdcc/protocol';
import { api } from '../lib/api.js';
import { nativeActionFields } from '../lib/native-action-fields.js';
import { CodexRevertTarget } from './CodexRevertTarget.js';
import { CodexThreadAttachments } from './CodexThreadAttachments.js';
import { CodexSectionDestination } from './CodexSectionDestination.js';
import { CodexReviewTarget, DEFAULT_CODEX_REVIEW_TARGET } from './CodexReviewTarget.js';
import { CodexGitMetadataEditor } from './CodexGitMetadataEditor.js';
import { ElicitationForm } from './ElicitationForm.js';
import { ClaudeRateLimits } from './ClaudeRateLimits.js';
import { CodexHooks } from './CodexHooks.js';
import { CodexNativeQueue } from './CodexNativeQueue.js';
import { CodexRateLimits } from './CodexRateLimits.js';
import { NativeSurface, NativeProcessSurface } from './NativeSurface.js';
import { DshHistorySearch } from './DshHistorySearch.js';
import { DshJobs } from './DshJobs.js';
import { DshAccountView } from './DshAccountView.js';
import { DshRetainedTerminals } from './DshRetainedTerminals.js';
import { DshSettingsProvenance } from './DshSettingsProvenance.js';
import { NativeDshSurface } from './NativeDshSurface.js';

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
interface Action { type: string; label: string; supported: boolean; requiresIdle?: boolean; schema: Record<string, unknown> }
const labels: Record<NativeActionReceipt['state'], string> = { dispatching: '正在执行，等待原生结果', submitted: '已提交，原生终态尚未确认', completed: '原生调用已返回，请核对操作结果', failed: '执行前已拒绝，请核对后重试', uncertain: '结果未确认，请查询原生状态，勿重复执行' };

/** Reads never activate a writer; each action has an explicit submit button. */
export function NativeControls(props: { sessionId: string; initialCommand?: string; agent?: AgentId }): React.ReactElement {
  return <NativeControlsView key={JSON.stringify([props.sessionId, props.agent])} {...props} />;
}

function NativeControlsView({ sessionId, initialCommand, agent }: { sessionId: string; initialCommand?: string; agent?: AgentId }): React.ReactElement {
  const generation = useRef({ sessionId, value: 0 });
  if (generation.current.sessionId !== sessionId) generation.current = { sessionId, value: generation.current.value + 1 };
  const [snapshot, setSnapshot] = useState<NativeControlSnapshot>();
  const [snapshotStale, setSnapshotStale] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const pending = useRef(false);
  const mounted = useRef(true);
  const [activity, setActivity] = useState('');
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; generation.current = { sessionId, value: generation.current.value + 1 }; }; }, []);
  const [selected, setSelected] = useState('');
  const [values, setValues] = useState<Record<string, string | boolean>>({});
  const [receipt, setReceipt] = useState<NativeActionReceipt>();
  const [result, setResult] = useState<unknown>();
  const [history, setHistory] = useState<unknown>();
  const [knownConfiguration, setKnownConfiguration] = useState<{ sessionId: string; recovery: ClaudeConfigurationRecovery }>();
  const refresh = async (): Promise<void> => {
    const current = generation.current;
    const [native, known] = await Promise.allSettled([api.nativeControls(sessionId, true),
      agent === 'claude-code' ? api.claudeConfiguration(sessionId) : Promise.resolve(undefined)]);
    if (!mounted.current || generation.current !== current || current.sessionId !== sessionId) return;
    if (known.status === 'fulfilled' && known.value !== undefined) setKnownConfiguration({ sessionId, recovery: known.value });
    if (known.status === 'rejected') setError(previous => [previous, `会话配置读取失败：${String(known.reason)}`].filter(Boolean).join('；'));
    if (native.status === 'rejected') throw native.reason;
    setSnapshot(native.value);
    setSnapshotStale(false);
    let commandId: string | null = null;
    try { commandId = sessionStorage.getItem(`native-action:${sessionId}`); } catch { /* optional read recovery */ }
    if (commandId) await api.nativeActionReceipt(sessionId, commandId).then(value => { if (mounted.current && generation.current === current) setReceipt(value); }).catch(failure => { if (mounted.current && generation.current === current) setError(previous => [previous, `操作回执读取失败：${String(failure)}。请刷新核对原生状态。`].filter(Boolean).join('；')); });
  };
  useEffect(() => {
    let live = true;
    pending.current = true; setBusy(true); setActivity('正在读取原生状态…');
    void refresh().catch(failure => { if (live) setError(failure instanceof Error ? failure.message : '原生读取失败'); }).finally(() => { if (live) { pending.current = false; setBusy(false); setActivity(''); } });
    return () => { live = false; };
  }, [sessionId, agent]);
  const read = async (kind: 'state' | 'history'): Promise<void> => {
    if (pending.current) return;
    pending.current = true; const current = generation.current;
    setBusy(true); setError(''); setActivity(kind === 'state' ? '正在刷新原生状态…' : '正在读取原生历史…');
    try {
      if (kind === 'state') { setSnapshotStale(true); await refresh(); }
      else { setHistory(undefined); const value = await api.nativeHistory(sessionId); if (mounted.current && generation.current === current) setHistory(value); }
    } catch (failure) { if (mounted.current && generation.current === current) setError(failure instanceof Error ? failure.message : '原生读取失败，请重试'); }
    finally { if (mounted.current && generation.current === current) { pending.current = false; setBusy(false); setActivity(''); } }
  };
  const submit = async (action: { type: string; [key: string]: unknown }, connect = false): Promise<void> => {
    if (pending.current) return;
    pending.current = true;
    const current = generation.current;
    const active = (): boolean => mounted.current && generation.current === current && current.sessionId === sessionId;
    setBusy(true); setError(''); setSnapshotStale(true); setReceipt(undefined); setResult(undefined); setActivity('正在提交原生操作…');
    const commandId = randomUuid();
    // Recovery keeps only the operation identity, never its form content.
    try {
      const prepared = connect ? action : nativeActionFields(action, selectedAction?.type === action.type ? selectedAction.schema : undefined, catalog, commandId);
      try { sessionStorage.setItem(`native-action:${sessionId}`, commandId); }
      catch { setError('浏览器无法保存本次操作的恢复标识；本页仍会显示结果，离开页面后可能无法恢复回执。'); }
      const response: NativeActionResponse = connect ? await api.connectNativeControls(sessionId, commandId)
        : await api.nativeAction(sessionId, { commandId, revision: snapshot?.revision, action: prepared });
      if (!active()) return;
      setReceipt(response.receipt); setResult(response.result);
      setValues({});
      try { await refresh(); } catch (failure) { if (active()) setError(`操作已返回，状态刷新失败：${String(failure)}。请刷新核对。`); }
    } catch (failure) {
      if (!active()) return;
      setError(failure instanceof Error ? failure.message : '原生操作失败');
      await api.nativeActionReceipt(sessionId, commandId).then(value => { if (active()) setReceipt(value); }).catch(failure => { if (active()) setError(previous => `${previous}；操作回执读取失败：${String(failure)}。请刷新核对后再操作。`); });
      if (!active()) return;
      try { await refresh(); } catch (failure) { if (active()) setError(previous => `${previous}；状态刷新失败：${String(failure)}`); }
    } finally { if (active()) { pending.current = false; setBusy(false); setActivity(''); } }
  };
  const catalog = object(snapshot?.catalog);
  const state = object(snapshot?.state);
  const known = knownConfiguration?.sessionId === sessionId ? knownConfiguration.recovery : undefined;
  const activeConfiguration = snapshot?.sessionId === sessionId && snapshot.agent === 'claude-code' && isClaudeQueryConfiguration(catalog['configuration']) ? catalog['configuration'] : undefined;
  const configuration = activeConfiguration ?? (known?.state === 'accepted' ? known.configuration : undefined);
  const actions = Array.isArray(catalog['actions']) ? catalog['actions'] as Action[] : [];
  const selectedAction = actions.find(action => action.type === selected);
  const fields = Object.entries(object(selectedAction?.schema['properties'])).filter(([name, schema]) => !['type', 'revision'].includes(name) && object(schema)['readOnly'] !== true);
  const required = new Set(Array.isArray(selectedAction?.schema['required']) ? selectedAction.schema['required'] as string[] : []);
  const execute = (): void => {
    if (!selectedAction || !selectedAction.supported || selectedAction.requiresIdle === true && state['turnActive'] === true) return;
    try {
      const action: { type: string; [key: string]: unknown } = { type: selectedAction.type };
      if (snapshot?.agent === 'claude-code' && ['rename', 'tag', 'delete'].includes(selectedAction.type)) action['revision'] = object(catalog['metadata'])['revision'];
      for (const [name, schema] of Object.entries(object(selectedAction.schema['properties']))) {
        if (object(schema)['readOnly'] === true && object(schema)['default'] !== undefined) action[name] = object(schema)['default'];
      }
      for (const [name, definition] of fields) {
        const schema = object(definition); const value = values[name] ?? (snapshot?.agent === 'codex' && selectedAction.type === 'review' && name === 'target' ? DEFAULT_CODEX_REVIEW_TARGET : undefined);
        if (value === undefined || typeof value === 'string' && value.trim() === '') {
          if (schema['type'] === 'boolean' && required.has(name)) action[name] = false;
          else if (required.has(name)) throw new Error(`请填写 ${String(schema['title'] ?? name)}`);
          continue;
        }
        action[name] = Array.isArray(schema['enum']) ? schema['enum'].find(option => String(option) === String(value))
          : schema['type'] === 'boolean' ? value : schema['type'] === 'integer' || schema['type'] === 'number' ? Number(value)
          : schema['type'] === 'string' ? value : JSON.parse(String(value)) as unknown;
        const parsed = action[name];
        if (parsed === undefined || typeof parsed === 'number' && (!Number.isFinite(parsed) || schema['type'] === 'integer' && !Number.isInteger(parsed)))
          throw new Error(`请检查 ${String(schema['title'] ?? name)} 的值`);
      }
      void submit(action);
    } catch (failure) { setError(failure instanceof Error ? failure.message : '请检查表单格式'); }
  };
  const interactions = Array.isArray(state['interactions']) ? state['interactions'].map(object).filter(value => value['kind'] === 'elicitation') : [];
  const dialogRefusals = snapshot?.agent === 'claude-code' && Array.isArray(state['dialogRefusals']) ? state['dialogRefusals'].map(object) : [];
  return <section aria-label="原生控制" className="native-controls" style={{ padding: 16, display: 'grid', gap: 12 }}>
    <p style={{ margin: 0 }}>读取当前 Agent 的原生状态，明确选择操作后提交。历史与配置沿用当前会话。</p>
    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
      <button className="btn" type="button" disabled={busy} onClick={() => { void read('state'); }}>刷新原生状态</button>
      {snapshot === undefined ? <button className="btn primary" type="button" disabled={busy} onClick={() => { void submit({ type: 'connect' }, true); }}>连接原生控制</button> : null}
    </div>
    {error ? <p role="alert">{error}</p> : null}
    {busy ? <p role="status">{activity}</p> : snapshot === undefined && !error ? <p role="status">尚未读取到原生状态，可刷新或连接原生控制。</p> : null}
    {snapshotStale && snapshot !== undefined ? <p className="muted" role="status">以下状态来自上次成功读取，当前结果尚未同步。</p> : null}
    {known?.state === 'unavailable' && activeConfiguration === undefined ? <p role="alert">{known.reason}</p> : null}
    {configuration ? <details data-testid="claude-configuration"><summary>{activeConfiguration === undefined ? '上次已接受的 Claude 会话配置' : '当前 Claude 会话配置'}</summary>
      <p role="status">{activeConfiguration === undefined ? '上次原生启动已接受；当前原生连接未确认。' : `原生启动已接受${configuration.restoredFromQueryId === undefined ? '' : ' · 已恢复会话配置'}；生成效果尚未确认。`}</p>
      <p>模型：{configuration.requestedModel ?? '沿用原生设置'}。以下为本会话显式设置的启动参数；空对象沿用原生设置。</p>
      <pre data-testid="claude-configuration-options" style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{JSON.stringify(configuration.options, null, 2)}</pre>
    </details> : null}
    {receipt ? <p role="status" data-testid="native-action-receipt">{receipt.type === 'stop-task'
      ? `${receipt.callReturnedAt === undefined ? '调用返回尚未确认' : '调用已返回'} · ${receipt.state === 'completed' ? '原生停止已确认' : labels[receipt.state]}`
      : receipt.state === 'failed' && receipt.error === 'native-rejected-without-effects'
        ? '原生已拒绝，未创建分叉；请在条件满足后重试' : labels[receipt.state]} · {receipt.type}</p> : null}
    {receipt?.sessionId === sessionId && receipt.type === 'fork' && receipt.state === 'completed' && receipt.continuation !== undefined ? <p role="status">
      分叉会话已建立。<a className="btn primary" data-testid="native-fork-continuation" href={`/s/${encodeURIComponent(receipt.continuation.sessionId)}`}>在分叉会话中继续</a>
    </p> : null}
    {snapshot ? <>
      <p style={{ margin: 0 }}>{snapshot.agent} · 原生会话 {snapshot.nativeId ?? '尚未建立'}</p>
      {actions.length === 0 ? <p className="muted">当前原生连接未提供可用操作。</p> : null}
      {dialogRefusals.map(refusal => { const payload = object(refusal['payload']); return <p key={String(refusal['requestId'])} data-testid="claude-dialog-refusal" role="status">
        Claude 原生对话 {String(payload['dialogKind'])} {refusal['status'] === 'unsupported' ? '未在此客户端声明' : '内容不符合已验证合同'}，此客户端未回应。
        请求 {String(refusal['requestId'])}{typeof payload['toolUseID'] === 'string' ? ` · 工具调用 ${payload['toolUseID']}` : ''}。原生对话由支持该类型的客户端或原生结束通知确认。
      </p>; })}
      <label>原生操作<select className="text-input" value={selected} disabled={busy} onChange={event => { setSelected(event.target.value); setValues(snapshot.agent === 'codex' && event.target.value === 'review' ? { target: DEFAULT_CODEX_REVIEW_TARGET } : {}); setResult(undefined); }}>
        <option value="">请选择操作</option>{actions.map(action => <option key={action.type} value={action.type} disabled={!action.supported}>{action.label}{action.supported ? '' : '（尚不可用）'}</option>)}
      </select></label>
      {selectedAction ? <form onSubmit={event => { event.preventDefault(); execute(); }}>
        {snapshot.agent === 'claude-code' && selectedAction.type === 'thinking' && ['0.3.322', '0.3.335'].includes(String(catalog['sdkVersion']))
          ? <p>enabled 不填写 budgetTokens 时使用自适应思考；固定预算需填写至少 1024 的整数。null 沿用原生设置，disabled 关闭扩展思考。调用返回后，模型实际效果仍需确认。</p> : null}
        {fields.map(([name, definition]) => {
          const schema = object(definition); const options = schema['enum'];
          if (snapshot.agent === 'codex' && selectedAction.type === 'revert' && name === 'beforeTurnId') return <CodexRevertTarget key={name}
            value={String(values[name] ?? '')} catalog={catalog} disabled={busy} onChange={value => setValues(previous => ({ ...previous, [name]: value }))} />;
          if (snapshot.agent === 'codex' && selectedAction.type === 'section-move' && name === 'destination') return <CodexSectionDestination key={name}
            value={String(values[name] ?? '')} catalog={catalog} nativeId={snapshot.nativeId ?? ''} current={object(state['thread'])['section']} disabled={busy}
            onChange={value => setValues(previous => ({ ...previous, [name]: value }))} />;
          if (snapshot.agent === 'codex' && selectedAction.type === 'metadata-update' && name === 'gitInfo') return <CodexGitMetadataEditor key={name}
            value={String(values[name] ?? '{}')} current={object(state['thread'])['gitInfo']} disabled={busy}
            onChange={value => setValues(previous => ({ ...previous, [name]: value }))} />;
          if (snapshot.agent === 'codex' && selectedAction.type === 'review' && name === 'target') return <CodexReviewTarget key={name}
            value={String(values[name] ?? DEFAULT_CODEX_REVIEW_TARGET)} disabled={busy}
            cwd={typeof object(state['thread'])['cwd'] === 'string' ? object(state['thread'])['cwd'] as string : undefined}
            onChange={value => setValues(previous => ({ ...previous, [name]: value }))} />;
          return <label key={name} style={{ display: 'block', marginBottom: 8 }}>{String(schema['title'] ?? name)}{required.has(name) ? '（必填）' : ''}
            {schema['type'] === 'boolean' ? <input type="checkbox" checked={values[name] === true} disabled={busy} onChange={event => setValues(previous => ({ ...previous, [name]: event.target.checked }))} />
              : Array.isArray(options) ? <select className="text-input" value={String(values[name] ?? '')} disabled={busy} onChange={event => setValues(previous => ({ ...previous, [name]: event.target.value }))}><option value="">请选择</option>{options.map(value => <option key={String(value)} value={String(value)}>{String(value)}</option>)}</select>
                : schema['type'] === 'string' || schema['type'] === 'integer' || schema['type'] === 'number' ? <input className="text-input" type={schema['format'] === 'password' || schema['writeOnly'] === true ? 'password' : schema['type'] === 'string' ? 'text' : 'number'} value={String(values[name] ?? '')} disabled={busy} onChange={event => setValues(previous => ({ ...previous, [name]: event.target.value }))} />
                  : <textarea className="text-input" aria-label={String(schema['title'] ?? name)} value={String(values[name] ?? '')} disabled={busy} onChange={event => setValues(previous => ({ ...previous, [name]: event.target.value }))} placeholder="JSON" />}
          </label>;
        })}
        <button className="btn primary" type="submit" disabled={busy || !selectedAction.supported || selectedAction.requiresIdle === true && state['turnActive'] === true}>提交{selectedAction.label}</button>
      </form> : null}
      {interactions.map(interaction => {
        const payload = object(interaction['payload']); const requestId = String(interaction['requestId']); const mode = payload['mode'];
        if (interaction['status'] !== 'pending') return <p key={requestId}>原生请求 {requestId}：{String(interaction['status'])}，等待原生确认。</p>;
        return <div key={requestId}><strong>{String(payload['message'] ?? '原生 MCP 请求')}</strong><ElicitationForm busy={busy} form={mode === 'url'
          ? { kind: 'url', url: String(payload['url'] ?? ''), elicitationId: String(payload['elicitationId'] ?? requestId), serverName: String(payload['serverName'] ?? 'MCP') }
          : { kind: 'form', schema: object(payload['requestedSchema']), serverName: String(payload['serverName'] ?? 'MCP') }}
          submit={answer => { void submit({ type: 'elicitation', requestId, ...answer }); }} /></div>;
      })}
      <details><summary>原生状态与能力</summary><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 400, overflow: 'auto' }}>{JSON.stringify({ state: snapshot.state, catalog: snapshot.catalog }, null, 2)}</pre></details>
      {snapshot.agent === 'codex' ? <CodexHooks discovery={catalog['hooks']} /> : null}
      {snapshot.agent === 'codex' ? <CodexRateLimits discovery={catalog['rateLimits']} /> : null}
      <button className="btn" type="button" disabled={busy} onClick={() => { void read('history'); }}>读取原生历史</button>
      {history === undefined ? null : <details open><summary>原生历史（当前页）</summary><pre style={{ whiteSpace: 'pre-wrap', maxHeight: 400, overflow: 'auto' }}>{JSON.stringify(history, null, 2)}</pre></details>}
      {result === undefined ? null : <details open><summary>本次原生返回</summary><pre style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', maxHeight: 400, overflow: 'auto' }}>{JSON.stringify(result, null, 2)}</pre></details>}
    </> : null}
    {snapshot?.agent === 'claude-code' ? <ClaudeRateLimits value={state['rateLimit']} /> : null}
    {snapshot?.agent === 'codex' ? <CodexNativeQueue value={state['nativeQueue']} /> : null}
    {snapshot?.agent === 'codex' || snapshot?.agent === 'claude-code' ? <details open={initialCommand !== undefined}><summary>原生 CLI</summary><NativeSurface sessionId={sessionId} agent={snapshot.agent} initialCommand={initialCommand} /></details> : null}
    {snapshot?.agent === 'codex' && snapshot.nativeId ? <CodexThreadAttachments key={`${sessionId}:${snapshot.nativeId}`} sessionId={sessionId} nativeId={snapshot.nativeId} /> : null}
    {snapshot?.agent === 'codex' ? <details><summary>原生进程终端</summary><NativeProcessSurface sessionId={sessionId} /></details> : null}
    {snapshot?.agent === 'dsh' ? <DshHistorySearch key={sessionId} /> : null}
    {snapshot?.agent === 'dsh' ? <DshJobs key={sessionId} sessionId={sessionId} jobs={catalog['jobs']} host={catalog['host']} /> : null}
    {snapshot?.agent === 'dsh' ? <DshAccountView key={sessionId} /> : null}
    {snapshot?.agent === 'dsh' && snapshot.nativeId ? <DshRetainedTerminals key={`${sessionId}:${snapshot.nativeId}`} sessionId={sessionId} nativeId={snapshot.nativeId} /> : null}
    {snapshot?.agent === 'dsh' ? <DshSettingsProvenance settings={catalog['settings']} /> : null}
    {snapshot?.agent === 'dsh' ? <details><summary>DSH 原生页面</summary><NativeDshSurface sessionId={sessionId} /></details> : null}
  </section>;
}

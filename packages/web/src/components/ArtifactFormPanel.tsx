import { useEffect, useId, useRef, useState } from 'react';
import { artifactValues, formatArtifactSubmission, type ArtifactField, type ArtifactFormState, type ArtifactSubmission, type ArtifactValues } from '@webdcc/protocol';
import { api } from '../lib/api.js';
import { randomUuid } from '../lib/uuid.js';
import { readArtifactDraft, writeArtifactDraft, type ArtifactDraft } from '../lib/artifact-drafts.js';
import { Markdown, MarkdownWorkspace } from './Markdown.js';

type Pending = { id: string; values: ArtifactValues };
const errorText = (cause: unknown): string => cause instanceof Error ? cause.message : String(cause);

function Field({ field, value, disabled, change }: { field: ArtifactField; value?: ArtifactValues[string]; disabled: boolean; change: (value: ArtifactValues[string]) => void }): React.ReactElement {
  const id = useId();
  const label = <Markdown text={field.label} />;
  if (field.type === 'checkbox') return <div className="checkbox"><input id={id} type="checkbox" checked={value === true} disabled={disabled} required={field.required} onChange={event => change(event.target.checked)} /><label htmlFor={id}>{label}</label></div>;
  return <div className="field"><label htmlFor={id}>{label}</label>{field.type === 'select'
    ? <select id={id} className="text-input" value={typeof value === 'string' ? value : ''} disabled={disabled} required={field.required} onChange={event => change(event.target.value)}>
      <option value="">请选择</option>{field.options?.map(option => <option key={option}>{option}</option>)}
    </select> : field.type === 'textarea'
      ? <textarea id={id} className="text-input" value={typeof value === 'string' ? value : ''} disabled={disabled} required={field.required} rows={4} maxLength={8000} onChange={event => change(event.target.value)} />
      : <input id={id} className="text-input" value={typeof value === 'string' || typeof value === 'number' ? value : ''} type={field.type} disabled={disabled} required={field.required} maxLength={8000} step={field.type === 'number' ? 'any' : undefined}
        onChange={event => change(event.target.value)} />}
  </div>;
}

function download(text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url; link.download = 'artifact-submission.md'; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

export function ArtifactFormPanel({ sessionId, workspaceId, seq, offset, onHandoff }: { sessionId: string; workspaceId?: string; seq: number; offset: number; onHandoff: (text: string) => void }): React.ReactElement {
  const draftKey = `${sessionId}:${seq}:${offset}`;
  const [recovery] = useState(() => {
    try { return { draft: readArtifactDraft(draftKey), error: '' }; }
    catch (cause) { return { draft: { values: {} } as ArtifactDraft, error: errorText(cause) }; }
  });
  const [state, setState] = useState<ArtifactFormState>();
  const [loadRevision, setLoadRevision] = useState(0);
  const [values, setValues] = useState<ArtifactValues>(recovery.draft.values);
  const [pending, setPending] = useState<Pending | undefined>(recovery.draft.pending);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const loadingMoreRef = useRef(false);
  const [hasMore, setHasMore] = useState(false);
  const [reset, setReset] = useState(0);
  const [error, setError] = useState(recovery.error);
  const [status, setStatus] = useState('');
  const [tab, setTab] = useState<'form' | 'records'>('form');
  useEffect(() => {
    let active = true;
    void api.artifact(sessionId, seq, offset).then(data => {
      if (active) { setState(data); setHasMore(data.submissions.length === 100); }
    }, cause => { if (active) setError(errorText(cause)); });
    return () => { active = false; };
  }, [sessionId, seq, offset, loadRevision]);

  const persist = (draft: ArtifactDraft): boolean => {
    try { writeArtifactDraft(draftKey, draft); return true; }
    catch (cause) { setError(`无法暂存提交：${errorText(cause)}`); return false; }
  };
  const change = (id: string, value: ArtifactValues[string]): void => {
    const next = { ...values, [id]: value };
    setValues(next); setStatus(''); setError(''); persist({ values: next });
  };

  const submit = async (): Promise<void> => {
    if (state === undefined || submittingRef.current) return;
    const input: Record<string, unknown> = { ...(pending?.values ?? values) };
    for (const field of state.form.fields) {
      const value = input[field.id];
      if (field.type === 'number' && typeof value === 'string' && value.trim() !== '') input[field.id] = Number(value);
    }
    const validated = artifactValues(state.form, input);
    if (validated === undefined) { setError('请检查必填字段和字段格式'); return; }
    const request = pending ?? { id: randomUuid(), values: validated };
    if (!persist({ values, pending: request })) return;
    setPending(request); submittingRef.current = true; setSubmitting(true); setError(''); setStatus('');
    try {
      const saved = await api.submitArtifact(sessionId, seq, offset, request);
      setState(current => current === undefined ? current : { ...current, submissions: [saved, ...current.submissions.filter(item => item.id !== saved.id)] });
      setValues({}); setReset(value => value + 1); setPending(undefined); persist({ values: {} }); setStatus('已保存'); setTab('records');
    } catch (cause) {
      setError(errorText(cause));
      const code = (cause as { status?: number })?.status;
      if (code !== undefined && code >= 400 && code < 500 && code !== 409) { setPending(undefined); persist({ values }); }
    } finally { submittingRef.current = false; setSubmitting(false); }
  };

  const more = async (before: ArtifactSubmission): Promise<void> => {
    if (loadingMoreRef.current) return;
    loadingMoreRef.current = true; setLoadingMore(true); setError('');
    try {
      const page = await api.artifact(sessionId, seq, offset, before);
      setState(current => current === undefined ? current : { ...current, submissions: [...current.submissions, ...page.submissions] });
      setHasMore(page.submissions.length === 100);
    } catch (cause) { setError(errorText(cause)); }
    finally { loadingMoreRef.current = false; setLoadingMore(false); }
  };

  if (state === undefined) return error === '' ? <p role="status">正在读取 Artifact…</p>
    : <div role="alert">{error} <button type="button" className="btn small" onClick={() => { setError(''); setLoadRevision(value => value + 1); }}>重试</button></div>;
  const { form, submissions } = state;
  return <div className="artifact-panel" data-testid="artifact-form">
    <MarkdownWorkspace.Provider value={workspaceId}>
      <h2>{form.title}</h2>
      {form.description === undefined ? null : <Markdown text={form.description} />}
      <div className="artifact-panel-tabs" role="tablist" aria-label="表单与记录"><button type="button" role="tab" aria-selected={tab === 'form'} onClick={() => setTab('form')}>表单</button><button type="button" role="tab" aria-selected={tab === 'records'} onClick={() => setTab('records')}>提交记录{`（${submissions.length}${hasMore ? '+' : ''}）`}</button></div>
      <form hidden={tab !== 'form'} key={reset} onSubmit={event => { event.preventDefault(); void submit(); }}>
        {form.fields.map(field => <Field key={field.id} field={field} value={values[field.id]} disabled={pending !== undefined} change={value => change(field.id, value)} />)}
        <div className="row-actions"><button type="submit" className="btn primary" disabled={submitting}>{submitting ? '保存中…' : pending === undefined ? '提交' : '重试提交'}</button></div>
      </form>
    </MarkdownWorkspace.Provider>
    <section hidden={tab !== 'records'} aria-label="提交记录">
      {submissions.length === 0 ? <p className="browser-empty">还没有提交记录</p> : null}
      {submissions.map(entry => {
        const summary = formatArtifactSubmission(form, entry);
        return <details key={entry.id} className="artifact-submission">
          <summary><time dateTime={entry.submittedAt}>{new Date(entry.submittedAt).toLocaleString()}</time></summary>
          <dl>{form.fields.filter(field => Object.hasOwn(entry.values, field.id)).map(field => <div key={field.id}><dt>{field.label}</dt><dd>{String(entry.values[field.id])}</dd></div>)}</dl>
          <div className="row-actions"><button type="button" className="btn small" onClick={() => onHandoff(summary)}>带到对话</button>
            <button type="button" className="btn small ghost" onClick={() => download(summary)}>导出 Markdown</button></div>
        </details>;
      })}
      {hasMore ? <button type="button" className="btn small" disabled={loadingMore} onClick={() => void more(submissions.at(-1)!)}>加载更多</button> : null}
    </section>
    {status === '' ? null : <span role="status">{status}</span>}
    {error === '' ? null : <p role="alert" className="status-failed">{error}</p>}
  </div>;
}

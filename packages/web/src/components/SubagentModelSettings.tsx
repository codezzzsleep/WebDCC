import { useEffect, useState } from 'react';
import type { CodexSubagentPreferences, CodexSubagentSettings } from '@webdcc/protocol';
import { api } from '../lib/api.js';

export function SubagentModelSettings({ sessionId, mainModel }: { sessionId: string; mainModel?: string }): React.ReactElement {
  const [expanded, setExpanded] = useState(false);
  const [snapshot, setSnapshot] = useState<CodexSubagentSettings>();
  const [choice, setChoice] = useState<CodexSubagentPreferences>({ catalogSkill: false });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (!expanded) return;
    let active = true; setBusy(true); setNotice('');
    void api.codexSubagentSettings(sessionId).then(value => { if (active) { setSnapshot(value); setChoice(value.preferences); } })
      .catch(error => { if (active) setNotice(String(error)); }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [sessionId, expanded, refresh]);
  const save = async () => {
    if (!snapshot || busy) return;
    setBusy(true); setNotice('');
    try { const value = await api.setCodexSubagentSettings(sessionId, snapshot.revision, choice); setSnapshot(value); setChoice(value.preferences); setNotice('已保存，后续原生子任务使用此设置'); }
    catch (error) { setNotice(error instanceof Error ? error.message : String(error)); }
    finally { setBusy(false); }
  };
  const selected = snapshot?.models.find(model => model.id === choice.model);
  return <details className="subagent-model-settings" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)} data-testid="subagent-model-settings">
    <summary>模型分工<span>{snapshot?.preferences.model ? `子任务 ${snapshot.models.find(model => model.id === snapshot.preferences.model)?.label ?? snapshot.preferences.model}` : '沿用原生设置'}</span></summary>
    {expanded ? <div className="subagent-model-form">
      <p className="muted">主任务：{mainModel ?? '原生默认模型'}</p>
      {snapshot && !snapshot.supported ? <p role="status">{snapshot.reason}</p> : null}
      <label>默认子 Agent 模型<select className="text-input" aria-label="默认子 Agent 模型" disabled={busy || !snapshot?.supported} value={choice.model ?? ''} onChange={event => setChoice({ catalogSkill: choice.catalogSkill, ...(event.target.value ? { model: event.target.value } : {}) })}>
        <option value="">沿用原生默认</option>
        {snapshot?.models.map(model => <option key={model.id} value={model.id}>{model.label}</option>)}
      </select></label>
      {selected?.reasoningEfforts?.length ? <label>子 Agent 思考强度<select className="text-input" aria-label="子 Agent 思考强度" disabled={busy} value={choice.reasoningEffort ?? ''} onChange={event => { const { reasoningEffort: _old, ...rest } = choice; setChoice({ ...rest, ...(event.target.value ? { reasoningEffort: event.target.value } : {}) }); }}>
        <option value="">模型默认</option>{selected.reasoningEfforts.map(effort => <option key={effort} value={effort}>{effort}</option>)}
      </select></label> : null}
      <label className="subagent-skill-toggle"><input type="checkbox" checked={choice.catalogSkill} disabled={busy || !snapshot?.supported} onChange={event => setChoice({ ...choice, catalogSkill: event.target.checked })} />提供可用模型 Skill</label>
      <p className="muted">仅此会话、当前 Provider。Skill 补充模型目录，调度仍由 Codex 决定；保存需要原生任务空闲。</p>
      <div className="subagent-model-actions"><button type="button" className="btn" disabled={busy || !snapshot} onClick={() => void save()}>{busy ? '正在处理…' : '保存'}</button>
        <button type="button" className="btn ghost" disabled={busy} onClick={() => setRefresh(value => value + 1)}>重新读取</button>
        <button type="button" className="btn ghost" disabled={busy || !snapshot} onClick={() => setChoice({ catalogSkill: false })}>恢复原生默认</button></div>
      {notice ? <p role="status" data-testid="subagent-model-notice">{notice}</p> : null}
    </div> : null}
  </details>;
}

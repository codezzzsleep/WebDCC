import { useEffect, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import type { CapabilitySnapshot } from '@webdcc/protocol';
import { api } from '../lib/api.js';
import { agentText } from '../lib/agents.js';

const compatibilityText = { compatible: '版本兼容', incompatible: '版本不兼容', unknown: '版本尚未确认', 'test-only': '测试运行时' };

export function CapabilitiesPage(): React.ReactElement {
  const [snapshot, setSnapshot] = useState<CapabilitySnapshot | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [sessionId, setSessionId] = useState('');
  const request = useRef(0);
  useEffect(() => () => { request.current++; }, []);
  const [query, setQuery] = useState('');
  const filteredCapabilities = snapshot?.capabilities.filter(capability => [capability.title, capability.agent, capability.methods.join(' ')].join(' ').toLowerCase().includes(query.toLowerCase()));
  const refresh = (scope?: string): void => {
    const version = ++request.current; setLoading(true); setError('');
    void api.capabilities(undefined, scope?.trim() || undefined).then(value => { if (version === request.current) { setSnapshot(value); setError(''); } })
      .catch(cause => { if (version === request.current) { setSnapshot(null); setError(cause instanceof Error ? cause.message : String(cause)); } }).finally(() => { if (version === request.current) setLoading(false); });
  };
  useEffect(() => { refresh(); }, []);
  return <main className="main"><div className="settings"><div className="settings-inner">
    <Link to="/settings/diagnostics" className="btn small ghost">返回诊断与排查</Link>
    <div className="row-actions"><h1>原生能力</h1><button className="btn" onClick={() => refresh(sessionId)} disabled={loading}>{loading ? '正在检查…' : '重新检查'}</button></div>
    <label className="field"><span>已连接的 Web 会话 ID（可选）</span><input className="text-input" aria-label="已连接的 Web 会话 ID（可选）" value={sessionId} maxLength={200} onChange={event => setSessionId(event.target.value)} /></label>
    <p>填写会话 ID 后读取该运行代际的账号/插件观察；会话需要已经连接。重新检查会更新观察，源码清单与真实验证分别记录。</p>
    {snapshot?.sessionObservation === undefined ? null : <details open><summary>所选会话的原生观察</summary>
      <p>{snapshot.sessionObservation.sessionId} · {agentText(snapshot.sessionObservation.agent).name} · generation {snapshot.sessionObservation.runtime.generation}</p>
      <p>账号：{snapshot.sessionObservation.account.status === 'observed' ? '原生已返回状态' : snapshot.sessionObservation.account.status === 'unavailable' ? '本次读取不可用' : '此目录未公开'}</p>
      <p>插件：{snapshot.sessionObservation.plugins.status === 'observed' ? '原生已返回集合' : snapshot.sessionObservation.plugins.status === 'unavailable' ? '本次读取不可用' : '此目录未公开'}</p>
      <pre className="output">{JSON.stringify({ account: snapshot.sessionObservation.account.value, plugins: snapshot.sessionObservation.plugins.value }, null, 2)}</pre>
      <p>返回集合或账号状态不代表全部能力已获授权，也不代表原生接受已完成。</p>
    </details>}
    <p>用于开发与验收的 Harness 功能接入清单。这里列出目标版本的接口及登记状态，部分状态仍待核验。</p>
    {loading && snapshot === null ? <p role="status" className="muted">正在读取原生能力清单…</p> : null}
    {error ? <div role="alert" className="error-card">{error}<button type="button" className="btn small" disabled={loading} onClick={() => refresh(sessionId)}>重试</button></div> : null}
    {snapshot?.runtimes.length === 0 ? <p className="muted">当前没有可用的原生运行时信息。</p> : null}
    {snapshot?.runtimes.map(runtime => <p key={runtime.agent}><strong>{agentText(runtime.agent).name}</strong> · {runtime.probe.version ?? '版本未知'} · {compatibilityText[runtime.compatibility]} · 插件配置{runtime.pluginStatus === 'verified' ? '已验证' : '待核对'}</p>)}
    {snapshot?.runtimes.map(runtime => runtime.runtimeContext === undefined ? null : <p key={`${runtime.agent}-context`}>
      {agentText(runtime.agent).name} · Host {runtime.hostId.slice(0, 12)} · {runtime.runtimeContext.status === 'observed' ? '已观察原生发布清单' : '发布清单未确认'}
      {' · '}profile：{runtime.runtimeContext.profile.status === 'unavailable-in-api' ? '原生未提供标识' : runtime.runtimeContext.profile.identity ?? '待核验'}
      {' · '}OS：{runtime.os === 'unknown' ? '原生未提供' : runtime.os}
    </p>)}
    <label className="field"><span>搜索能力</span><input className="text-input" aria-label="搜索能力" value={query} onChange={event => setQuery(event.target.value)} /></label>
    {snapshot && filteredCapabilities?.length === 0 ? <p className="muted">{query ? '没有匹配的能力。' : '当前没有登记的能力。'}</p> : null}
    {filteredCapabilities?.map(capability => <details key={capability.id}>
      <summary>{agentText(capability.agent).name} · {capability.title} · {capability.structuredVerified || capability.fallbackVerified ? '已验证' : capability.structuredImplemented ? '源码已接入，待验证' : capability.implementationStatus === 'partial' ? '源码部分接入，待验证' : '接入范围待核实'}</summary>
      <p>{capability.reason}</p><p>原生可用性：{capability.nativeAvailability} · 接口：{capability.apiExposure}</p>
      <ul>{capability.methods.map(method => {
        const implementation = capability.methodImplementations?.find(entry => entry.method === method);
        return <li key={method}><code>{method}</code> · {implementation?.structuredImplemented ? '源码已接入，待验证' : '源码接入待核实'}
          {implementation?.sourceRefs.map(source => <div key={source}><small>源码依据：<code>{source}</code></small></div>)}
        </li>;
      })}</ul>
    </details>)}
  </div></div></main>;
}

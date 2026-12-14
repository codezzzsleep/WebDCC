import { useEffect, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import type { ExtensionChoice, ExtensionPreferences, ExtensionSettings, InputSkillCatalog } from '@webdcc/protocol';
import { useAppData } from '../lib/appData.js';
import { useStoreVersion } from '../lib/hooks.js';
import { store } from '../lib/store.js';
import { api } from '../lib/api.js';
import { AgentMark } from '../components/AgentMark.js';
import { Icon } from '../components/Icon.js';

export function ExtensionsPage(): React.ReactElement {
  useStoreVersion();
  const { workspaces } = useAppData();
  const sessions = store.getSessions();
  const [scope, setScope] = useState('default');
  const [settings, setSettings] = useState<ExtensionSettings>();
  const [draft, setDraft] = useState<ExtensionPreferences>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [catalog, setCatalog] = useState<InputSkillCatalog>();
  const [checking, setChecking] = useState(false);
  const [loading, setLoading] = useState(true);
  const loadRequest = useRef(0);
  const catalogRequest = useRef(0);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; loadRequest.current++; catalogRequest.current++; }; }, []);
  const session = scope.startsWith('session:') ? sessions.find(item => item.id === scope.slice(8)) : undefined;
  useEffect(() => {
    let active = true;
    const request = ++loadRequest.current;
    catalogRequest.current++;
    setSettings(undefined); setDraft(undefined); setCatalog(undefined); setError(''); setStatus(''); setLoading(true); setChecking(false);
    void api.extensions(scope).then(result => { if (active) { setSettings(result); setDraft(result.preferences); } })
      .catch(cause => { if (active && request === loadRequest.current) setError(cause instanceof Error ? cause.message : String(cause)); })
      .finally(() => { if (active && request === loadRequest.current) setLoading(false); });
    return () => { active = false; catalogRequest.current++; };
  }, [scope]);
  const retryLoad = (): void => {
    const request = ++loadRequest.current;
    setSettings(undefined); setDraft(undefined); setError(''); setLoading(true);
    void api.extensions(scope).then(result => { if (request === loadRequest.current) { setSettings(result); setDraft(result.preferences); } })
      .catch(cause => { if (request === loadRequest.current) setError(cause instanceof Error ? cause.message : String(cause)); })
      .finally(() => { if (request === loadRequest.current) setLoading(false); });
  };
  const save = async (): Promise<void> => {
    if (!settings || !draft || busy) return;
    setBusy(true); setError(''); setStatus('');
    try { const next = await api.saveExtensions(scope, settings.revision, draft); if (mounted.current) { setSettings(next); setDraft(next.preferences); setStatus('已保存；下次启动原生运行时生效'); } }
    catch (cause) { if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (mounted.current) setBusy(false); }
  };
  const check = async (): Promise<void> => {
    if (!session || checking) return;
    const request = ++catalogRequest.current;
    setChecking(true); setError('');
    try { const result = await api.inputSkills(session.agent, session.workspaceId, session.id); if (request === catalogRequest.current) setCatalog(result); }
    catch (cause) { if (request === catalogRequest.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (request === catalogRequest.current) setChecking(false); }
  };
  return <main className="main" data-testid="extensions-page"><div className="settings"><div className="settings-inner">
    <div><h1>扩展与文件交付</h1><p className="lead">选择平台提供的交付说明，保留 Agent 原生的 Skill、MCP 和工作方式。</p></div>
    <label className="field"><span>设置范围</span><select className="text-input" value={scope} disabled={busy} onChange={event => setScope(event.target.value)}>
      <option value="default">所有工作区的默认值</option>{workspaces.map(item => <option key={item.id} value={`workspace:${item.id}`}>工作区 · {item.name}</option>)}{sessions.map(item => <option key={item.id} value={`session:${item.id}`}>会话 · {item.title ?? item.id}</option>)}
    </select></label>
    {loading ? <p className="muted" role="status">正在读取扩展设置…</p> : null}
    {!loading && !settings && !error ? <p className="muted">扩展设置暂不可用。</p> : null}
    <section className="panel extension-panel"><div className="panel-head"><div><h2>Web Artifacts 基础包</h2><p className="muted">文件交付、HTML / SVG、公式、图表、表单与记录的使用说明</p></div><a className="btn small" href="/api/artifact-skill?download=1" download="SKILL.md"><Icon name="fileText" size={14} />下载 Skill</a></div>
      <div className="extension-choices">{(['codex', 'claude-code', 'dsh'] as const).map(agent => <label className="field" key={agent}><span><AgentMark agent={agent} />{agent === 'codex' ? 'Codex' : agent === 'claude-code' ? 'Claude Code' : 'DSH'}</span>
        <select className="text-input" value={draft?.[agent] ?? 'inherit'} disabled={!draft || busy || agent === 'dsh'} onChange={event => setDraft(current => current && { ...current, [agent]: event.target.value as ExtensionChoice })}><option value="inherit">继承</option><option value="on">开启</option><option value="off">关闭</option></select>
        <small>{agent === 'dsh' ? '在实际 Host 的原生 Skill 目录安装' : settings?.effective[agent] ? '当前生效偏好：开启' : '当前生效偏好：关闭'}</small></label>)}</div>
      <div className="extension-details"><p>优先级：会话 → 工作区 → 默认值；初始默认关闭。平台只增加自己的交付 Skill，关闭后不再提供这个增量，用户自行安装的扩展继续保留。</p>
        <p>Codex 0.172.0 使用原生额外 Skill 根；Claude 使用本地插件。更改在下一次原生运行启动时应用，已有运行不会自动重启。保存偏好不等于当前运行已发现或已加载。</p>
        <p>DSH 的文件和扩展由实际 Host 管理。本机路径不能代替远端安装；下载 Skill 后按 Host 原生 Skill provider 配置安装。</p></div>
      <div className="row-actions"><button type="button" className="btn primary" disabled={!draft || busy} onClick={() => void save()}>{busy ? '保存中…' : '保存选择'}</button>{status ? <span role="status">{status}</span> : null}</div>
    </section>
    <section className="panel"><h2>原生发现与加载</h2><p className="lead">专项 Skill 和 MCP 继续通过各 Agent 的原生目录、配置或控制台管理。这里回读所选会话可提供的实际目录。</p>
      {session ? <div className="row-actions"><button type="button" className="btn small" disabled={checking} onClick={() => void check()}>{checking ? '正在读取…' : catalog ? '重新核对原生 Skill 目录' : '核对本会话的原生 Skill 目录'}</button><Link className="btn small ghost" to="/s/$sid" params={{ sid: session.id }} search={{}}>打开会话与原生控制</Link></div> : <p className="muted">在上方选择一个会话后核对原生发现状态。</p>}
      {checking && !catalog ? <p role="status" className="muted">正在读取原生 Skill 目录…</p> : null}
      {!checking && session && !catalog && !error ? <p className="muted">尚未读取本会话的原生 Skill 目录。</p> : null}
      {catalog ? <div className="extension-catalog"><p className="muted">{catalog.scope === 'current-runtime' ? '当前运行的原生目录' : '工作区预览目录'} · {catalog.status}</p>{catalog.reason ? <p>{catalog.reason}</p> : null}{catalog.skills.length === 0 ? <p className="muted">此目录中没有发现 Skill。</p> : null}{catalog.skills.map(skill => <div className="extension-native-row" key={skill.skillId}><strong>{skill.name}</strong><small>{skill.enabled ? '原生目录已启用' : '原生目录已停用'}</small><p>{skill.description}</p></div>)}<p className="muted">目录发现只证明可用性。是否在当前轮加载，应以原生记录中的实际读取或调用为准。</p></div> : null}
    </section>
    <section className="panel"><h2>输入与输出文件</h2><div className="extension-details"><p>上传后保留附件身份；需要文件路径时，使用已复制到实际工作区的可读路径。远端 Host 使用其原生接收回执。</p><p>最终成果放到当前工作区的 <code>deliverables/</code>，在回复中给出明确文件链接。成果目录保留来源消息；普通内部读写继续属于工作过程。</p><p>HTML 预览默认隔离，联网由用户开启。表单提交记录由平台保存；任意 HTML 的浏览器本地状态不自动成为平台记录。</p></div></section>
    {error ? <div className="error-card" role="alert">{error}{!settings ? <button type="button" className="btn small" onClick={retryLoad}>重试</button> : session ? <button type="button" className="btn small" disabled={checking} onClick={() => void check()}>重试读取目录</button> : null}</div> : null}
  </div></div></main>;
}

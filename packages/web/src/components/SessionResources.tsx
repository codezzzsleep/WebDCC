import type { InputSkillCatalog, NativeResourceInventory, SessionNativeResourceSnapshot, SessionResource, SessionResources as ResourceIndex } from '@webdcc/protocol';
import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';
import { store } from '../lib/store.js';
import { Icon } from './Icon.js';
import { Link } from '@tanstack/react-router';
import { isPreviewFile } from '../lib/workspace-url.js';
import { openFilePreview } from '../lib/file-preview.js';

function resourceEvidence(entry: SessionResource): string {
  if (entry.source === 'skill-invocation' || entry.source === 'mcp-call') return entry.status === 'failed' ? '调用失败' : entry.status === 'running' ? '调用中' : entry.status === 'completed' ? '原生调用完成' : '原生调用记录';
  if (entry.source === 'memory-recall') return '原生记忆召回';
  if (entry.source === 'memory-citation') return '原生记忆引用';
  if (entry.source === 'reply-link') return '已交付';
  if (entry.source === 'user-reference') return '用户提供';
  if (entry.source === 'skill-selection') return '消息中已选择';
  if (entry.source === 'attachment') return '已发送附件';
  if (entry.status === 'failed') return entry.source === 'read' ? '读取失败' : '改动失败';
  if (entry.status === 'running') return entry.source === 'read' ? '读取中' : '改动中';
  if (entry.status === 'deleted') return '已删除';
  if (entry.status === 'unknown') return entry.source === 'read' ? '读取记录' : '改动记录';
  return entry.source === 'read' ? '已读取' : '已改动';
}

function evidence(entry: SessionResource): string {
  return `${entry.scope === 'subagent' ? '子任务 · ' : ''}${resourceEvidence(entry)}`;
}

function ResourceList({ entries, sessionId, workspaceId, onJump }: { entries: SessionResource[]; sessionId: string; workspaceId: string; onJump: (seq: number) => void }): React.ReactElement {
  const active = useRef(true);
  const [locating, setLocating] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [details, setDetails] = useState<string | null>(null);
  useEffect(() => { active.current = true; return () => { active.current = false; }; }, []);
  const locate = async (seq: number): Promise<void> => {
    setLocating(seq); setError(null);
    try {
      if (!store.getEvents(sessionId).some(event => event.seq === seq)) {
        const result = await api.eventEvidence(sessionId, seq);
        if (!active.current) return;
        if (result.event.sessionId !== sessionId || result.event.seq !== seq) throw new Error('返回的文件记录不属于当前会话。');
        store.applyEvent(result.event, true);
      }
      if (active.current) onJump(seq);
    } catch (cause) { if (active.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (active.current) setLocating(null); }
  };
  return <ul className="session-resource-list">{entries.map(entry => {
    const href = entry.fileId === undefined ? entry.path === undefined ? undefined : api.rawUrl(workspaceId, entry.path) : `/files/${encodeURIComponent(entry.fileId)}`;
    return <li key={entry.id} className="session-resource" data-testid="session-resource" data-resource-source={entry.source}>
      <div className="session-resource-heading"><Icon name={entry.mime?.startsWith('image/') ? 'image' : 'fileText'} size={16} />
        {href === undefined || entry.status === 'deleted' ? <span className="session-resource-name">{entry.name}</span> : entry.fileId === undefined && entry.path !== undefined && isPreviewFile(entry.path)
          ? <Link className="session-resource-name" to="/s/$sid" params={{ sid: sessionId }} search={{ dock: 'files', path: entry.path, ...(entry.source === 'reply-link' ? { source: entry.seq } : {}) }} title={entry.path}>{entry.name}</Link>
          : <a className="session-resource-name" href={href} target="_blank" rel="noreferrer" title={entry.path ?? entry.name} onClick={event => {
            if (entry.fileId === undefined || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault(); openFilePreview(entry.fileId);
          }}>{entry.name}</a>}
        {['skill-invocation', 'memory-recall', 'memory-citation', 'mcp-call'].includes(entry.source) ? <span className={entry.status === 'failed' ? 'status-failed' : 'muted'} style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>{evidence(entry)}</span> : null}
      </div>
      <button type="button" className="icon-btn session-resource-more" aria-label={`详情：${entry.name}`} aria-expanded={details === entry.id} onClick={() => setDetails(value => value === entry.id ? null : entry.id)}><Icon name="more" size={14} /></button>
      {details === entry.id ? <div className="session-resource-detail"><span className={entry.status === 'failed' ? 'status-failed' : 'muted'}>{evidence(entry)}</span>
        {entry.path === undefined && entry.reference === undefined ? null : <span className="session-resource-path">{entry.reference ?? entry.path}</span>}
        <button type="button" className="link-button" disabled={locating !== null} onClick={() => { void locate(entry.seq); }}>{locating === entry.seq ? '正在定位…' : '查看过程'}</button>
      </div> : null}
    </li>;
  })}{error === null ? null : <li className="status-failed" role="alert">无法定位文件记录：{error}</li>}</ul>;
}

function NativeInventory({ inventory, title }: { inventory: NativeResourceInventory; title: string }): React.ReactElement {
  return <details className="session-skill-catalog"><summary>{title}：{inventory.total} 项{inventory.complete ? '' : '（已返回部分，完整数量无法确认）'}</summary>
    <ul>{inventory.entries.map((entry, index) => <li key={`${entry.name}:${index}`}>{entry.name}{entry.status === undefined ? null : <span className="muted"> · {entry.status}</span>}{entry.toolCount === undefined ? null : <span className="muted"> · {entry.toolCount} 个工具</span>}</li>)}</ul>
    {inventory.total > inventory.entries.length ? <p className="muted">显示 {inventory.entries.length} 项，共记录 {inventory.total} 项。</p> : null}
  </details>;
}

/** Mounted only while the information card is open. No file bodies or native
 * connections are fetched here; the skill catalog is an explicit user action.
 */
export function SessionResources({ sessionId, workspaceId, agent, resetSeq, onJump }: { sessionId: string; workspaceId: string; agent: string; resetSeq: number; onJump: (seq: number) => void }): React.ReactElement {
  return <SessionResourcePanel key={`${agent}:${workspaceId}:${sessionId}:${resetSeq}`} sessionId={sessionId} workspaceId={workspaceId} agent={agent} resetSeq={resetSeq} onJump={onJump} />;
}

function SessionResourcePanel({ sessionId, workspaceId, agent, resetSeq, onJump }: { sessionId: string; workspaceId: string; agent: string; resetSeq: number; onJump: (seq: number) => void }): React.ReactElement {
  const [index, setIndex] = useState<ResourceIndex | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [catalog, setCatalog] = useState<InputSkillCatalog | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [nativeRevision, setNativeRevision] = useState(0);
  const [nativeSnapshot, setNativeSnapshot] = useState<SessionNativeResourceSnapshot | null>(null);
  const [nativeLoading, setNativeLoading] = useState(false);
  const [nativeError, setNativeError] = useState<string | null>(null);
  useEffect(() => {
    if (nativeRevision === 0) return;
    let cancelled = false;
    setNativeLoading(true); setNativeError(null);
    void api.sessionNativeResources(sessionId).then(result => {
      if (result.sessionId !== sessionId || result.agent !== agent) throw new Error('原生目录不属于当前会话。');
      if (!cancelled) setNativeSnapshot(result);
    }).catch((cause: unknown) => { if (!cancelled) setNativeError(cause instanceof Error ? cause.message : String(cause)); })
      .finally(() => { if (!cancelled) setNativeLoading(false); });
    return () => { cancelled = true; };
  }, [nativeRevision, sessionId, agent]);
  useEffect(() => {
    let cancelled = false, busy = false;
    const load = async (): Promise<void> => {
      if (busy) return;
      busy = true;
      try {
        const result = await api.sessionResources(sessionId);
        if (result.sessionId !== sessionId || result.resetSeq !== resetSeq) throw new Error('会话记录已更新，请重新打开信息区。');
        if (!cancelled) { setIndex(result); setError(null); }
      } catch (cause) { if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause)); }
      finally { busy = false; }
    };
    void load();
    const timer = window.setInterval(() => { void load(); }, 5000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [sessionId, resetSeq, revision]);
  useEffect(() => {
    if (catalogRevision === 0) return;
    let cancelled = false;
    setCatalogLoading(true); setCatalogError(null);
    void api.inputSkills(agent, workspaceId, sessionId).then(result => {
      if (!cancelled) setCatalog(result);
    }).catch((cause: unknown) => { if (!cancelled) setCatalogError(cause instanceof Error ? cause.message : String(cause)); })
      .finally(() => { if (!cancelled) setCatalogLoading(false); });
    return () => { cancelled = true; };
  }, [agent, workspaceId, sessionId, catalogRevision]);
  const current = index?.sessionId === sessionId && index.resetSeq === resetSeq ? index : null;
  return <div data-testid="session-resources">
    <div className="session-resources-toolbar"><button type="button" className="link-button" onClick={() => setRevision(value => value + 1)}>刷新</button>
      <button type="button" className="link-button" disabled={nativeLoading} onClick={() => setNativeRevision(value => value + 1)}>{nativeLoading ? '正在读取原生目录…' : '读取原生资源目录'}</button>
      <Link className="link-button" to="/s/$sid" params={{ sid: sessionId }} search={{ dock: 'artifact-guide' }}>交付指南</Link></div>
    {nativeError === null ? null : <p className="status-failed" role="alert">原生资源目录读取失败：{nativeError}</p>}
    {nativeSnapshot === null ? null : <p className="muted">原生目录查询时间：{new Date(nativeSnapshot.observedAt).toLocaleString()}。目录表示该次查询时可见的资源，不代表当前上下文全部加载。</p>}
    {error === null ? current === null ? <p className="dock-notice" role="status">正在读取会话文件清单…</p> : null : <p className="status-failed" role="alert">文件清单读取失败：{error}</p>}
    {(['outputs', 'inputs', 'memory', 'skills', 'mcp'] as const).map(group => {
      const titles = { outputs: '输出文件', inputs: '输入文件', memory: 'Memory', skills: 'Skills', mcp: 'MCP' };
      const empty = { outputs: '尚无文件交付', inputs: '尚无用户文件', memory: '尚无记忆记录', skills: '尚无技能记录', mcp: '尚无 MCP 调用记录' };
      const list = current?.[group] ?? [];
      return <details key={group} className="session-resource-section" open={expanded[`section:${group}`] ?? (list.length > 0 && (group === 'outputs' || group === 'inputs'))} onToggle={event => { const open = event.currentTarget.open; setExpanded(value => value[`section:${group}`] === open ? value : { ...value, [`section:${group}`]: open }); }} data-testid={`session-resources-${group}`} aria-label={titles[group]}>
        <summary><h3>{titles[group]}{current === null ? null : <span className="muted">{current.totals[group] === undefined ? '无法确认' : `${current.totals[group]}${group === 'memory' || group === 'skills' || group === 'mcp' ? ' 条记录' : ''}`}</span>}</h3></summary>
        <div className="session-resource-group-body">
        {current === null || (group !== 'skills' && group !== 'memory') ? null : <p className="muted">{group === 'skills' ? '记录选择、调用与文件操作' : '记录文件操作、原生召回与引用'}；子任务来源单独标注，不代表进入主会话。当前上下文的完整加载量无法确认。</p>}
        {current === null || group !== 'skills' ? null : current.context?.skills === undefined ? <p className="muted">尚无原生可用技能目录记录，数量无法确认。</p> : <details className="session-skill-catalog"><summary>最近原生目录：{current.context.skills.total} 个可用 Skill{current.context.skills.complete ? '' : '（不完整）'}</summary>
          <p className="muted">记录 #{current.context.skills.seq} 的可用目录；可用不代表已读取，后续配置可能已变化。</p>
          <ul>{current.context.skills.entries.map(entry => <li key={entry.name}>{entry.name}</li>)}</ul>
          {current.context.skills.total > current.context.skills.entries.length ? <p className="muted">显示 {current.context.skills.entries.length} 项，共 {current.context.skills.total} 项。</p> : null}
        </details>}
        {current === null || group !== 'memory' || !current.context?.memoryLocations.length ? null : <details><summary>原生记忆配置位置（{current.context.memoryLocations.length}）</summary><p className="muted">配置位置不代表其中的文件已加载。</p><ul>{current.context.memoryLocations.map(location => <li key={`${location.name}:${location.reference}`}><span>{location.name}</span><span className="session-resource-path">{location.reference}</span></li>)}</ul></details>}
        {current === null || group !== 'mcp' ? null : <>
          <p className="muted">仅记录可识别的原生 MCP 工具调用；相同工具保留最近状态。连接、认证与调用是不同状态，完整可用范围无法据此确认。</p>
          {current.context?.mcp === undefined ? <p className="muted">尚无原生 MCP 目录记录，数量无法确认。</p> : <><p className="muted">最近原生记录 #{current.context.mcp.seq}，后续连接状态可能已变化。</p><NativeInventory inventory={current.context.mcp} title="最近原生 MCP 目录" /></>}
          {agent === 'dsh' ? <p className="muted">当前 DSH 接口未提供已验证的会话 MCP 目录与调用身份，统计覆盖不完整。</p> : null}
        </>}
        {nativeSnapshot === null || (group !== 'skills' && group !== 'mcp') ? null : nativeSnapshot[group] === undefined ? <p className="muted">本次原生查询未提供{group === 'skills' ? '技能目录' : '会话 MCP 目录'}，数量无法确认。</p> : <NativeInventory inventory={nativeSnapshot[group]} title={group === 'skills' ? '本次查询的原生技能目录' : '本次查询的原生 MCP 目录'} />}
        {current === null ? null : list.length === 0 ? <p className="muted">{empty[group]}</p> : <ResourceList entries={expanded[group] ? list : list.slice(0, 3)} sessionId={sessionId} workspaceId={workspaceId} onJump={onJump} />}
        {list.length > 3 ? <button type="button" className="link-button" aria-expanded={!!expanded[group]} onClick={() => setExpanded(value => ({ ...value, [group]: !value[group] }))}>{expanded[group] ? '收起' : `全部 ${list.length} 项`}</button> : null}
        {current !== null && (current.totals[group] ?? 0) > list.length ? <p className="muted">显示最近 {list.length} 项，共 {current.totals[group]} 项。</p> : null}
        {group !== 'skills' ? null : <>
          <button type="button" className="link-button" disabled={catalogLoading} onClick={() => setCatalogRevision(value => value + 1)}>{catalogLoading ? '正在读取技能目录…' : catalog === null ? '查看可用技能' : '刷新可用技能'}</button>
          {catalogError === null ? null : <p className="status-failed" role="alert">技能目录读取失败：{catalogError}</p>}
          {catalog === null ? null : <div className="session-skill-catalog"><p className="muted">{catalog.scope === 'current-runtime' ? '当前 Agent 的可用技能' : '工作区可用技能'}</p>
            {catalog.status === 'error' || catalog.status === 'unavailable' ? <p className="muted">{catalog.reason ?? '当前没有可读取的技能目录。'}</p> : catalog.skills.length === 0 ? <p className="muted">目录中暂无技能。</p> : <ul className="session-resource-list">{catalog.skills.map(skill => <li key={skill.skillId} className="session-resource"><strong>{skill.name}</strong>{skill.enabled ? null : <span className="muted"> · 已停用</span>}<details><summary>说明</summary><p className="muted">{skill.description}</p></details></li>)}</ul>}
          </div>}
        </>}
        </div>
      </details>;
    })}
  </div>;
}

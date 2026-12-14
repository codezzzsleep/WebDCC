import { useEffect } from 'react';
import { codexSubagentRecoveryText, codexSubagentSnapshotKey, codexSubagentStatusLabel, type CodexSubagentView } from '@webdcc/protocol';
import { Icon } from './Icon.js';
import { Markdown, MarkdownWorkspace } from './Markdown.js';
import { CodexChildItem } from './CodexChildItem.js';
import { CodexChildStop } from './CodexChildStop.js';
import { CodexChildCommand } from './CodexChildCommand.js';
import { SubagentTabs, subagentGroup, subagentGroups, subagentPreview, useSubagentReader, type SubagentTab } from './SubagentReader.js';
import type { SubagentSelection } from '../lib/subagent-navigation.js';

export const codexChildName = (child: CodexSubagentView): string => child.agentPath?.replace(/\/$/, '').split('/').at(-1) || child.childId;

function ChildContent({ sessionId, child, tab }: { sessionId: string; child: CodexSubagentView; tab: SubagentTab }): React.ReactNode {
  if (tab === 'result') {
    const results = child.results.filter(result => result.nativePhase !== 'commentary');
    const message = child.snapshots?.findLast(snapshot => snapshot.applied && snapshot.message !== null)?.message;
    return <>
      {results.length === 0 ? message ? <><p className="claude-task-source">原生调用返回的摘要</p><Markdown text={message} /></> : <p className="muted">{child.nativeStatus === 'running' ? '正在工作，结果会显示在这里。' : '原生尚未提供结果。'}</p> : null}
      {results.map(result => <div key={JSON.stringify([result.nativeTurnId ?? null, result.itemId])} data-testid="codex-child-result"
        data-child-id={child.childId} data-native-turn-id={result.nativeTurnId} data-native-item-id={result.itemId}>
        {result.incomplete ? <p role="status">正文未完成</p> : null}<Markdown text={result.text} />
      </div>)}
      {Object.entries(child.turns).filter(([, turn]) => turn.error != null).map(([id, turn]) => <div className="subagent-failure" role="status" key={id}>
        <strong>原生任务出错</strong><pre className="output">{typeof turn.error === 'string' ? turn.error : JSON.stringify(turn.error, null, 2)}</pre>
      </div>)}
    </>;
  }
  if (tab === 'process') return <>
    {child.items?.map(item => <CodexChildItem key={JSON.stringify([item.nativeTurnId, item.itemId])} item={item} />)}
    {child.results.filter(result => result.nativePhase === 'commentary').map(result => <Markdown key={JSON.stringify([result.nativeTurnId, result.itemId])} text={result.text} />)}
    {(child.commands?.length ?? 0) > 0 ? <details open data-testid="codex-child-process"><summary>执行过程（{child.commands!.length} 条命令）</summary>
      {child.commands!.map(command => <CodexChildCommand key={JSON.stringify([command.nativeTurnId, command.itemId])} sessionId={sessionId} childId={child.childId} command={command} />)}
    </details> : <p className="muted">尚无可展示的命令记录。</p>}
  </>;
  return <>
    <details open className="subagent-source"><summary>原生身份</summary>
      <p>原生线程：{child.childId}<br />父线程：{child.parentThreadId}</p>
      {child.agentPath === undefined ? null : <p>Agent 路径：{child.agentPath}</p>}
      {child.model === undefined ? null : <p>模型：{child.model}</p>}
    </details>
    {child.results.map(result => <details className="subagent-source" key={JSON.stringify([result.nativeTurnId, result.itemId])}><summary>查看原文 · {result.itemId}</summary>
      <p>轮次：{result.nativeTurnId ?? '原生未提供'}</p><pre className="output" data-testid="codex-child-result-source">{result.text}</pre>
    </details>)}
    {child.snapshots?.map(snapshot => <details key={codexSubagentSnapshotKey(snapshot)} data-testid="codex-collab-observation" data-child-id={child.childId} data-native-call-id={snapshot.callId}>
      <summary>原生 {snapshot.tool} 观测 · {codexSubagentStatusLabel(snapshot.status)}</summary>
      <p>调用：{snapshot.callId} · {snapshot.callStatus}<br />来源线程：{snapshot.senderThreadId}<br />来源轮次：{snapshot.nativeTurnId ?? '原生未提供来源轮次'}</p>
      {snapshot.applied ? null : <p role="status">此调用的观测未用于当前子状态。</p>}
      {snapshot.message === null ? <p>原生没有返回正文</p> : <pre className="output" data-testid="codex-collab-message">{snapshot.message}</pre>}
    </details>)}
  </>;
}

export function CodexSubagentPanel({ sessionId, workspaceId, children, parentState, request }: {
  sessionId: string; workspaceId?: string; children: CodexSubagentView[]; parentState: string | undefined; request?: SubagentSelection;
}): React.ReactElement | null {
  const reader = useSubagentReader(`wdcc:subagent-reader:codex:${sessionId}`, request);
  useEffect(() => { if (children.length > 0) reader.reconcile(new Set(children.map(child => child.childId))); }, [reader.selectedId, children]);
  const selected = children.find(child => child.childId === reader.selectedId);
  if (children.length === 0) return null;
  const recoveryText = codexSubagentRecoveryText(parentState, children);
  return <MarkdownWorkspace.Provider value={workspaceId}><section ref={reader.ref} className="task-bar codex-tasks" data-testid="codex-subagents-panel" aria-label="Codex 子任务">
    {selected === undefined ? <div className="task-bar-head"><strong>全部任务</strong><span className="summary">{children.filter(child => child.nativeStatus === 'running').length} 运行中 · {children.length} 总计</span></div>
      : <div className="agent-task-navigation"><button type="button" className="btn small ghost" onClick={() => reader.select()}><Icon name="arrowLeft" size={14} />全部任务</button></div>}
    {recoveryText === undefined ? null : <p role="status" className="subagent-recovery">{recoveryText}</p>}
    <div className="subagent-task-body" aria-label="子任务详情">
      {subagentGroups.map(group => {
        const members = children.filter(child => subagentGroup(child.nativeStatus) === group);
        if (members.length === 0) return null;
        return <section className="subagent-group" key={group}>
          {selected === undefined ? <h3>{group}<span>{members.length}</span></h3> : null}
          {members.map(child => {
            const open = selected?.childId === child.childId;
            const preview = child.results.at(-1)?.text ?? child.snapshots?.findLast(snapshot => snapshot.applied && snapshot.message !== null)?.message;
            return <details className="codex-child" key={child.childId} data-testid="codex-child" data-child-id={child.childId} data-reader-key={child.childId} open={open} hidden={selected !== undefined && !open}>
              <summary onClick={event => { event.preventDefault(); if (!open) reader.select(child.childId); }}>
                <span className="agent-task-heading"><span className="agent-task-name" title={child.agentPath ?? child.childId}>{codexChildName(child)}</span><span className={`agent-task-status ${child.nativeStatus}`}>{codexSubagentStatusLabel(child.nativeStatus)}</span><Icon name="chevronRight" size={14} /></span>
                {!open && preview ? <span className="agent-task-preview">{subagentPreview(preview)}</span> : null}
                {child.model === undefined ? null : <span className="agent-task-model" title={child.model}>{child.model}</span>}
              </summary>
              {open ? <div className="codex-child-body"><CodexChildStop key={JSON.stringify([sessionId, child.parentThreadId, child.childId, child.nativeTurnId, child.rootTurnId])} sessionId={sessionId} child={child} /><SubagentTabs value={reader.tab} onChange={reader.setTab}>{tab => <ChildContent sessionId={sessionId} child={child} tab={tab} />}</SubagentTabs></div> : null}
            </details>;
          })}
        </section>;
      })}
    </div>
  </section></MarkdownWorkspace.Provider>;
}

import { useState } from 'react';
import { codexSubagentRecoveryText, codexSubagentSnapshotKey, codexSubagentStatusLabel, type CodexSubagentView } from '@webdcc/protocol';
import { Icon } from './Icon.js';
import { Markdown, MarkdownWorkspace } from './Markdown.js';
import { CodexChildCommand } from './CodexChildCommand.js';

function Child({ sessionId, child }: { sessionId: string; child: CodexSubagentView }): React.ReactElement {
  const [open, setOpen] = useState(false);
  return <details className="codex-child" data-testid="codex-child" data-child-id={child.childId}
    onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{child.agentPath ?? child.childId} · {codexSubagentStatusLabel(child.nativeStatus)}</summary>
    {open ? <div className="codex-child-body">
      <details className="subagent-source"><summary>原生身份</summary>
        <p>原生线程：{child.childId}<br />父线程：{child.parentThreadId}</p>
        {child.model === undefined ? null : <p>模型：{child.model}</p>}
      </details>
      {child.results.map(result => <div key={JSON.stringify([result.nativeTurnId ?? null, result.itemId])} data-testid="codex-child-result"
        data-child-id={child.childId} data-native-turn-id={result.nativeTurnId} data-native-item-id={result.itemId}>
        {result.incomplete ? <p role="status">正文未完成</p> : null}
        <Markdown text={result.text} />
        <details className="subagent-source"><summary>查看原文</summary><pre className="output" data-testid="codex-child-result-source">{result.text}</pre></details>
      </div>)}
      {(child.commands?.length ?? 0) > 0 ? <details data-testid="codex-child-process"><summary>执行过程（{child.commands!.length} 条命令）</summary>
        {child.commands!.map(command => <CodexChildCommand key={JSON.stringify([command.nativeTurnId, command.itemId])}
          sessionId={sessionId} childId={child.childId} command={command} />)}
      </details> : null}
      {child.snapshots?.map(snapshot => <details key={codexSubagentSnapshotKey(snapshot)} data-testid="codex-collab-observation"
        data-child-id={child.childId} data-native-call-id={snapshot.callId}>
        <summary>原生 {snapshot.tool} 观测 · {codexSubagentStatusLabel(snapshot.status)}</summary>
        <p>调用：{snapshot.callId} · {snapshot.callStatus}<br />来源线程：{snapshot.senderThreadId}<br />
          来源轮次：{snapshot.nativeTurnId ?? '原生未提供来源轮次'}</p>
        {snapshot.applied ? null : <p role="status">此调用的观测未用于当前子状态。</p>}
        {snapshot.message === null ? <p>原生没有返回正文</p> : <pre className="output" data-testid="codex-collab-message">{snapshot.message}</pre>}
      </details>)}
    </div> : null}
  </details>;
}

export function CodexSubagentPanel({ sessionId, workspaceId, children, parentState }: {
  sessionId: string; workspaceId?: string; children: CodexSubagentView[]; parentState: string | undefined;
}): React.ReactElement | null {
  if (children.length === 0) return null;
  const recoveryText = codexSubagentRecoveryText(parentState, children);
  return <MarkdownWorkspace.Provider value={workspaceId}><section className="task-bar codex-tasks" data-testid="codex-subagents-panel" aria-label="Codex 子任务">
    <details data-testid="codex-subagents-disclosure">
      <summary className="task-bar-head"><Icon name="tool" size={15} /><strong>子任务</strong>
        <span className="summary">{children.filter(child => child.nativeStatus === 'completed').length} 已完成 · {children.filter(child => child.nativeStatus === 'running').length} 运行中 · {children.length} 总计</span>
        <Icon name="chevronDown" size={14} />
      </summary>
      <div className="subagent-task-body" tabIndex={0} aria-label="子任务详情">
        {recoveryText === undefined ? null : <p role="status">{recoveryText}</p>}
        {children.map(child => <Child key={child.childId} sessionId={sessionId} child={child} />)}
      </div>
    </details>
  </section></MarkdownWorkspace.Provider>;
}

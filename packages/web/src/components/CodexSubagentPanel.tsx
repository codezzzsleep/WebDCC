import { useRef, useState } from 'react';
import { codexSubagentRecoveryText, codexSubagentSnapshotKey, codexSubagentStatusLabel, type CodexSubagentView } from '@webdcc/protocol';
import { Icon } from './Icon.js';
import { Markdown, MarkdownWorkspace } from './Markdown.js';
import { CodexChildCommand } from './CodexChildCommand.js';

function Child({ sessionId, child, open, hidden, onSelect }: { sessionId: string; child: CodexSubagentView; open: boolean; hidden: boolean; onSelect: () => void }): React.ReactElement {
  const name = child.agentPath?.replace(/\/$/, '').split('/').at(-1) || child.childId;
  const status = codexSubagentStatusLabel(child.nativeStatus);
  const last = child.results.at(-1)?.text ?? child.snapshots?.findLast(snapshot => snapshot.message !== null)?.message;
  const preview = last?.split('\n').find(line => line.trim() !== '')?.replace(/^#+\s*/, '');
  return <details className="codex-child" data-testid="codex-child" data-child-id={child.childId} open={open} hidden={hidden}>
    <summary onClick={event => { event.preventDefault(); onSelect(); }}>
      <span className="agent-task-heading"><span className="agent-task-name" title={child.agentPath ?? child.childId}>{name}</span><span className={`agent-task-status ${child.nativeStatus}`}> · {status}</span><Icon name="chevronRight" size={14} /></span>
      {!open && preview && preview !== name ? <span className="agent-task-preview">{preview}</span> : null}
    </summary>
    {open ? <div className="codex-child-body">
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
      <details className="subagent-source"><summary>原生身份</summary>
        <p>原生线程：{child.childId}<br />父线程：{child.parentThreadId}</p>
        {child.agentPath === undefined ? null : <p>Agent 路径：{child.agentPath}</p>}
        {child.model === undefined ? null : <p>模型：{child.model}</p>}
      </details>
    </div> : null}
  </details>;
}

export function CodexSubagentPanel({ sessionId, workspaceId, children, parentState }: {
  sessionId: string; workspaceId?: string; children: CodexSubagentView[]; parentState: string | undefined;
}): React.ReactElement | null {
  const [selectedId, setSelectedId] = useState<string>();
  const panel = useRef<HTMLElement>(null);
  const selected = children.find(child => child.childId === selectedId);
  const selectChild = (childId: string): void => {
    setSelectedId(childId);
    requestAnimationFrame(() => {
      panel.current?.closest('.agent-side-content')?.scrollTo({ top: 0 });
      [...panel.current?.querySelectorAll<HTMLElement>('[data-testid="codex-child"]') ?? []]
        .find(element => element.dataset['childId'] === childId)?.querySelector<HTMLElement>('summary')?.focus({ preventScroll: true });
    });
  };
  const returnToList = (): void => {
    setSelectedId(undefined);
    requestAnimationFrame(() => {
      [...panel.current?.querySelectorAll<HTMLElement>('[data-testid="codex-child"]') ?? []]
        .find(element => element.dataset['childId'] === selectedId)?.querySelector<HTMLElement>('summary')?.focus();
    });
  };
  if (children.length === 0) return null;
  const recoveryText = codexSubagentRecoveryText(parentState, children);
  return <MarkdownWorkspace.Provider value={workspaceId}><section ref={panel} className="task-bar codex-tasks" data-testid="codex-subagents-panel" aria-label="Codex 子任务">
    <details open data-testid="codex-subagents-disclosure">
      <summary className="task-bar-head"><strong>任务</strong>
        <span className="summary">{children.filter(child => child.nativeStatus === 'completed').length} 已完成 · {children.filter(child => child.nativeStatus === 'running').length} 运行中 · {children.length} 总计</span>
        <Icon name="chevronDown" size={14} />
      </summary>
      {selected === undefined ? null : <div className="agent-task-navigation"><button type="button" className="btn small ghost" onClick={returnToList}><Icon name="arrowLeft" size={14} />全部任务</button></div>}
      <div className="subagent-task-body" tabIndex={0} aria-label="子任务详情">
        {recoveryText === undefined ? null : <p role="status">{recoveryText}</p>}
        {children.map(child => <Child key={child.childId} sessionId={sessionId} child={child}
          open={selected?.childId === child.childId} hidden={selected !== undefined && selected.childId !== child.childId}
          onSelect={() => selected?.childId === child.childId ? returnToList() : selectChild(child.childId)} />)}
      </div>
    </details>
  </section></MarkdownWorkspace.Provider>;
}

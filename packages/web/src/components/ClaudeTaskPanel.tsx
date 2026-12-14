import { useEffect } from 'react';
import { claudeTaskKey, claudeTaskStatusLabel, type ClaudeTaskOutput, type ClaudeTaskRun, type ClaudeTaskViews } from '@webdcc/protocol';
import { ClaudeTaskStop } from './ClaudeTaskStop.js';
import { useClaudeTaskControls } from '../lib/claude-task-controls.js';
import { Icon } from './Icon.js';
import { Markdown, MarkdownWorkspace } from './Markdown.js';
import { SubagentTabs, subagentGroup, subagentGroups, subagentPreview, useSubagentReader, type SubagentTab } from './SubagentReader.js';
import type { SubagentSelection } from '../lib/subagent-navigation.js';

function Output({ output, raw = false }: { output: ClaudeTaskOutput; raw?: boolean }): React.ReactElement {
  return <div className="claude-task-output" data-testid="claude-task-output" data-output-kind={output.kind} data-native-item-key={output.itemKey}>
    <small>{output.kind === 'reasoning' ? '任务思考' : output.kind === 'assistant.message' ? '任务输出' : '任务工具'}
      {output.live ? ' · 正在输出' : output.incomplete ? ' · 已保留部分输出' : ''}
      {output.incomplete && output.kind === 'tool.call' ? ' · 执行状态待确认' : ''}</small>
    {!raw && ['assistant.message', 'reasoning'].includes(output.kind) ? <Markdown text={output.text} /> : <pre className="output">{output.text}</pre>}
    {!raw ? null : <details><summary>输出身份</summary><pre className="output">{JSON.stringify(output.origin, null, 2)}</pre></details>}
  </div>;
}

function TaskOutput({ run, tab }: { run: ClaudeTaskRun; tab: SubagentTab }): React.ReactElement {
  if (tab === 'process') {
    const outputs = run.outputs.filter(output => output.kind !== 'assistant.message');
    return <>{outputs.length ? outputs.map(output => <Output key={output.itemKey} output={output} />) : <p className="muted">尚无可展示的过程记录。</p>}</>;
  }
  if (tab === 'raw') return <>
    <details open className="subagent-source"><summary>原生身份</summary><p className="claude-task-source">任务：<code>{run.taskId}</code> · 本次运行：<code>{run.runId ?? '待确认'}</code></p>
      <p className="claude-task-source">原生会话：<code>{run.nativeSessionId ?? '待确认'}</code>{run.toolUseId === undefined ? null : <> · 来源工具：<code>{run.toolUseId}</code></>}</p>
      {run.parentTaskId === undefined ? null : <p className="claude-task-source">父任务：<code>{run.parentTaskId}</code></p>}
      {run.subagentType === undefined ? null : <p>{run.subagentType}</p>}
    </details>
    <details><summary>原生任务记录</summary><pre className="output">{JSON.stringify(run.native, null, 2)}</pre></details>
    {run.outputs.map(output => <Output key={output.itemKey} output={output} raw />)}
  </>;
  const answers = run.outputs.filter(output => output.kind === 'assistant.message');
  return <>
    {run.summary === undefined ? null : <div className="claude-task-summary"><Markdown text={run.summary} /></div>}
    {run.error === undefined ? null : <pre className="output subagent-failure" role="status">{run.error}</pre>}
    {answers.map(output => <Output key={output.itemKey} output={output} />)}
    {!answers.length && run.summary === undefined ? <p className="muted">{run.status === 'running' ? '正在工作，结果会显示在这里。' : '原生尚未提供结果。'}</p> : null}
    {run.outputFile === undefined ? null : <p className="claude-task-source">输出文件：<code>{run.outputFile}</code></p>}
    {run.resourceLinks?.map((value, index) => {
      const resource = value !== null && typeof value === 'object' ? value as { name?: unknown; uri?: unknown } : {};
      return typeof resource.uri === 'string' ? <p className="claude-task-source" key={index}>输出资源：{typeof resource.name === 'string' ? resource.name : ''} <code>{resource.uri}</code></p> : null;
    })}
  </>;
}

export function ClaudeTaskPanel({ sessionId, workspaceId, view, request, active = true }: {
  sessionId: string; workspaceId?: string; view: ClaudeTaskViews; request?: SubagentSelection; active?: boolean;
}): React.ReactElement | null {
  const reader = useSubagentReader(`wdcc:subagent-reader:claude:${sessionId}`, request);
  useEffect(() => {
    if (view.tasks.length > 0 || view.unassignedOutputs.length > 0)
      reader.reconcile(new Set(view.tasks.flatMap(task => [claudeTaskKey(task), ...task.previousRuns.map(claudeTaskKey)]).concat(view.unassignedOutputs.length > 0 ? ['unassigned'] : [])));
  },
    [reader.selectedId, view.tasks, view.unassignedOutputs.length]);
  const snapshot = useClaudeTaskControls(sessionId, active && view.tasks.length > 0);
  const selectedTask = view.tasks.find(task => claudeTaskKey(task) === reader.selectedId || task.previousRuns.some(run => claudeTaskKey(run) === reader.selectedId));
  const selectedRun = selectedTask === undefined ? undefined : claudeTaskKey(selectedTask) === reader.selectedId ? selectedTask : selectedTask.previousRuns.find(run => claudeTaskKey(run) === reader.selectedId);
  const unassigned = reader.selectedId === 'unassigned';
  const detail = selectedTask !== undefined || unassigned;
  if (view.tasks.length === 0 && view.unassignedOutputs.length === 0) return null;
  return <MarkdownWorkspace.Provider value={workspaceId}><section ref={reader.ref} className="task-bar claude-tasks" aria-label="Claude 任务" data-testid="claude-tasks-panel">
    {detail ? <div className="agent-task-navigation"><button type="button" className="btn small ghost" onClick={() => reader.select()}><Icon name="arrowLeft" size={14} />全部任务</button></div>
      : <div className="task-bar-head"><strong>全部任务</strong><span className="summary">{view.tasks.filter(task => !task.ambient && task.status === 'running').length} 运行中 · {view.tasks.length} 总计</span></div>}
    <div className="claude-task-body">
      {subagentGroups.map(group => {
        const members = view.tasks.filter(task => subagentGroup(task.status) === group);
        if (!members.length) return null;
        return <section className="subagent-group" key={group}>
          {detail ? null : <h3>{group}<span>{members.length}</span></h3>}
          <ul className="claude-task-list">{members.map(task => {
            const key = claudeTaskKey(task), open = selectedTask === task;
            const run = open ? selectedRun ?? task : task;
            const parents = view.tasks.filter(parent => parent.taskId === task.parentTaskId && parent.nativeSessionId === task.nativeSessionId);
            const parent = parents.length === 1 ? parents[0] : undefined;
            const children = view.tasks.filter(child => child.parentTaskId === task.taskId && child.nativeSessionId === task.nativeSessionId);
            const preview = task.summary ?? task.outputs.findLast(output => output.kind === 'assistant.message')?.text;
            return <li className="claude-task-node" key={key} data-testid="claude-task" data-task-id={task.taskId} data-run-id={task.runId ?? ''} data-reader-key={key} hidden={detail && !open}>
              <details open={open}><summary onClick={event => { event.preventDefault(); if (!open) reader.select(key); }}>
                <span className="agent-task-heading"><strong className="agent-task-name">{task.description || task.taskId}</strong><span className={`claude-task-status agent-task-status ${run.status}`}>{claudeTaskStatusLabel(run.status)}</span><Icon name="chevronRight" size={14} /></span>
                {task.ambient ? <small>后台维护</small> : null}
                {task.parentTaskId === undefined ? null : <span className="agent-task-parent">父任务：{parent?.description || task.parentTaskId}</span>}
                {!open && preview ? <span className="agent-task-preview">{subagentPreview(preview)}</span> : null}
                {!open && task.status === 'unknown' && task.backgroundPresence === 'absent' ? <span className="agent-task-preview">当前后台列表未列出此任务，结果待确认。</span> : null}
              </summary>
              {open ? <div className="claude-task-detail" data-selected-run-id={run.runId ?? ''}>
                {run === task ? null : <p role="status">先前运行 · {run.runId ?? '待确认'}</p>}
                {run.status !== 'unknown' ? null : <p role="status">{run.backgroundPresence === 'present' ? '任务在后台，当前状态待确认。' : run.backgroundPresence === 'absent' ? '当前后台列表未列出此任务，结果待确认。' : '尚未收到当前任务状态。'}</p>}
                {run !== task ? null : <ClaudeTaskStop sessionId={sessionId} task={task} snapshot={snapshot} />}
                <SubagentTabs value={reader.tab} onChange={reader.setTab}>{tab => <>
                  <TaskOutput run={run} tab={tab} />
                  {tab !== 'raw' ? null : <>
                    {parent === undefined ? null : <button className="link-button" type="button" onClick={() => reader.select(claudeTaskKey(parent))}>查看父任务：{parent.description || parent.taskId}</button>}
                    {children.length === 0 ? null : <div className="subagent-relations"><strong>子任务</strong>{children.map(child => <button className="link-button" type="button" key={claudeTaskKey(child)} onClick={() => reader.select(claudeTaskKey(child))}>{child.description || child.taskId}</button>)}</div>}
                    {task.previousRuns.length === 0 ? null : <details className="claude-task-history"><summary>先前运行（{task.previousRuns.length}）</summary>
                      {task.previousRuns.map(prior => <div key={claudeTaskKey(prior)} data-testid="claude-task-prior-run"><p>运行：<code>{prior.runId ?? '待确认'}</code> · {claudeTaskStatusLabel(prior.status)}</p>
                        <button className="link-button" type="button" onClick={() => reader.select(claudeTaskKey(prior))}>查看此运行</button>
                        <TaskOutput run={prior} tab="raw" /></div>)}
                    </details>}
                  </>}
                </>}</SubagentTabs>
              </div> : null}
              </details>
            </li>;
          })}</ul>
        </section>;
      })}
      {!view.unassignedOutputs.length ? null : <details open={unassigned} hidden={detail && !unassigned} className="subagent-unassigned" data-testid="claude-task-unassigned" data-reader-key="unassigned">
        <summary onClick={event => { event.preventDefault(); if (!unassigned) reader.select('unassigned'); }}>子任务输出（任务身份待确认）<Icon name="chevronRight" size={14} /></summary>
        {!unassigned ? null : <><p className="muted">这些输出尚未与原生任务唯一关联，单独保留。</p>{view.unassignedOutputs.map(output => <div key={output.itemKey}><p className="claude-task-source">来源工具：<code>{output.origin.parentToolUseId}</code></p><Output output={output} /></div>)}</>}
      </details>}
    </div>
  </section></MarkdownWorkspace.Provider>;
}

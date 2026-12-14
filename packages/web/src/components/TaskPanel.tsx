import { useState } from 'react';
import { currentGoal, goalLabel } from '@webdcc/protocol';
import { useStoreVersion } from '../lib/hooks.js';
import { store } from '../lib/store.js';
import { agentText } from '../lib/agents.js';
import { Icon, Spinner } from './Icon.js';

/**
 * 输入框上方的任务条（DSH 的"任务"位置）。三家用同一个位置，内容是各自原生的：
 * DSH 的任务清单、Claude 的任务、Codex 的计划显示为"任务"；原生会话目标显示为"目标"。
 */
export function TaskPanel({ sessionId }: { sessionId: string }): React.ReactElement | null {
  useStoreVersion();
  const [planState, setPlanState] = useState({ sessionId, open: false });
  const planOpen = planState.sessionId === sessionId && planState.open;
  const session = store.getSession(sessionId);
  const turns = store.getTurns(sessionId);
  const plan = [...turns].reverse().find((turn) => turn.plan !== undefined)?.plan;
  const goalData = currentGoal(store.getConversationEvents(sessionId));
  const showGoal = goalData !== undefined && goalData.status !== 'cleared' && goalData.objective !== '';
  if (store.isViewingConversationHistory(sessionId) || plan === undefined && !showGoal) return null;

  const agentName = agentText(session?.agent ?? '').name;
  const items = plan ?? [];
  const isCompleted = (status: string): boolean => status === 'completed' || status === 'done';
  const done = items.filter((item) => isCompleted(item.status)).length;
  const doing = items.filter((item) => item.status === 'in_progress').length;

  return (
    <>
      {showGoal && goalData !== undefined ? (
        <div className="task-bar" data-testid="goal-panel">
          <div className="task-bar-head" style={{ cursor: 'default' }}>
            <Icon name="target" size={15} />
            <strong>目标</strong>
            <span className="summary">
              {goalData.objective} · {goalLabel(goalData)}
            </span>
            {goalData.tokensUsed === undefined ? null : <span className="origin">用量 {goalData.tokensUsed.toLocaleString()}{goalData.tokenBudget == null ? '' : ` / ${goalData.tokenBudget.toLocaleString()}`} tok</span>}
            {goalData.roundsStarted === undefined ? null : <span className="origin" data-testid="goal-rounds">轮次 {goalData.roundsStarted}{goalData.maxGoalRounds === undefined ? '' : ` / ${goalData.maxGoalRounds}`}</span>}
            {goalData.blockedReason === undefined ? null : <span className="summary" data-testid="goal-block-reason">{goalData.blockedReason.message}</span>}
            <span className="origin">{agentName} 的目标</span>
          </div>
        </div>
      ) : null}
      {plan !== undefined ? (
        <div className="task-bar" data-testid="plan-panel">
          <button type="button" className="task-bar-head" onClick={() => setPlanState({ sessionId, open: !planOpen })} aria-expanded={planOpen}>
            <Icon name="listChecks" size={15} />
            <strong>任务</strong>
            <span className="summary">
              {done} 已完成 · {doing} 进行中 · {items.length - done - doing} 待处理
            </span>
            <span className="origin">{agentName}</span>
            <Icon name={planOpen ? 'chevronDown' : 'chevronUp'} size={14} strokeWidth={2} />
          </button>
          {planOpen ? (
            <ul className="task-items">
              {items.map((item, index) => {
                const rawStatus: string = item.status;
                const status = isCompleted(rawStatus) ? 'completed' : rawStatus;
                return (
                  <li key={index} className={status}>
                    {status === 'completed' ? (
                      <Icon name="check" size={14} strokeWidth={2.2} />
                    ) : status === 'in_progress' ? (
                      <Spinner size={13} />
                    ) : status === 'failed' ? (
                      <Icon name="alert" size={14} />
                    ) : (
                      <Icon name="more" size={14} />
                    )}
                    <span>{item.text}</span>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

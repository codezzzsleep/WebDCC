import { agentText, type AgentKey } from '../lib/agents.js';
import antigravity from '../assets/harness/antigravity.svg';
import claudeCode from '../assets/harness/claude.svg';
import codex from '../assets/harness/codex.svg';
import dsh from '../assets/harness/deepseek.svg';

const icons: Record<AgentKey, string> = { antigravity, 'claude-code': claudeCode, codex, dsh };

export function AgentMark({ agent, strong = false, size = 'sm' }: { agent: string; strong?: boolean; size?: 'sm' | 'md' }): React.ReactElement {
  const info = agentText(agent);
  const icon = Object.hasOwn(icons, agent) ? icons[agent as AgentKey] : undefined;
  return (
    <span className={`agent-mark ${strong ? 'strong' : ''} ${size}`} title={info.name} aria-hidden="true">
      {icon ? <img src={icon} alt="" draggable={false} /> : info.mark}
    </span>
  );
}

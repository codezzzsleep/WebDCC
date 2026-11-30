import { useEffect, useState } from 'react';
import { api } from '../lib/api.js';
import { Markdown } from './Markdown.js';

export function ArtifactGuide({ onHandoff }: { onHandoff: (text: string) => void }): React.ReactElement {
  const [text, setText] = useState<string>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    void api.artifactSkill().then(result => { if (active) setText(result.text); }, cause => { if (active) setError(String(cause)); });
    return () => { active = false; };
  }, [revision]);
  return <div className="artifact-panel" data-testid="artifact-guide">
    <h2>交付指南</h2><p>Codex、Claude Code 和 DSH 共用这些能力。可以把指南带到对话，或下载后通过 Agent 的原生技能目录使用。</p>
    <div className="row-actions"><button type="button" className="btn small" disabled={text === undefined} onClick={() => { if (text !== undefined) onHandoff(text); }}>带到对话</button>
      <a className="btn small" href="/api/artifact-skill?download=1" download="SKILL.md">下载 Skill</a></div>
    {text !== undefined ? <Markdown text={text.replace(/^---\n[\s\S]*?\n---\n/, '')} /> : error === '' ? <p role="status">正在读取指南…</p>
      : <p role="alert">{error} <button type="button" className="btn small" onClick={() => { setError(''); setRevision(value => value + 1); }}>重试</button></p>}
  </div>;
}

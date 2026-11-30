import { useEffect, useId, useState } from 'react';
import type { Mermaid } from 'mermaid';

let renderer: Promise<Mermaid> | undefined;

export function MermaidDiagram({ source }: { source: string }): React.ReactElement {
  const id = useId().replace(/[^\w-]/g, '');
  const [result, setResult] = useState<{ source: string; image?: string }>();

  useEffect(() => {
    let active = true;
    let image: string | undefined;
    renderer ??= import('mermaid').then(({ default: mermaid }) => {
      mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', htmlLabels: false, suppressErrorRendering: true });
      return mermaid;
    });
    void renderer.then(async mermaid => {
      if (!active) return;
      const { svg } = await mermaid.render(`wdcc-diagram-${id}`, source);
      if (!active) return;
      image = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
      setResult({ source, image });
    }).catch(() => { if (active) setResult({ source }); });
    return () => { active = false; if (image !== undefined) URL.revokeObjectURL(image); };
  }, [id, source]);

  if (result?.source !== source) return <p role="status">正在渲染流程图…</p>;
  if (result.image === undefined) return <div><p role="status">无法渲染此流程图</p><pre className="code-block">{source}</pre></div>;
  return <figure className="mermaid-diagram"><img src={result.image} alt="Mermaid 流程图" />
    <details><summary>查看源码</summary><pre className="code-block">{source}</pre></details>
  </figure>;
}

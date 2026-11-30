interface Node {
  type: string;
  value?: string;
  lang?: string;
  children?: Node[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

/** Project SVG source into the existing code-block renderer. Other HTML and
 * code examples retain Markdown's normal behavior; no raw HTML is enabled. */
export function remarkSvg(): (tree: Node, file: { value: unknown }) => void {
  return (tree, file) => {
    const source = String(file.value);
    const svg = (value: string): Node => ({ type: 'code', lang: 'svg', value });
    const visit = (parent: Node): void => {
      if (!parent.children) return;
      parent.children = parent.children.flatMap(node => {
        if (node.type === 'html' && /^\s*<svg[\s>]/i.test(node.value ?? '')) return [svg(node.value!)];
        if (node.type !== 'paragraph' || !node.children) { visit(node); return [node]; }
        const result: Node[] = [], children = node.children;
        let from = 0;
        for (let i = 0; i < children.length; i++) {
          const first = children[i]!;
          if (first.type !== 'html' || !/^<svg[\s>]/i.test(first.value ?? '')) continue;
          if (i > from) result.push({ type: 'paragraph', children: children.slice(from, i) });
          let depth = 0, end = i;
          for (; end < children.length; end++) {
            const child = children[end]!;
            if (child.type !== 'html') continue;
            if (/^<svg[\s>]/i.test(child.value ?? '')) depth++;
            if (/^<\/svg\s*>/i.test(child.value ?? '') && --depth === 0) break;
          }
          end = Math.min(end, children.length - 1);
          result.push(svg(source.slice(first.position?.start.offset, children[end]?.position?.end.offset)));
          i = end; from = end + 1;
        }
        if (from === 0) return [node];
        if (from < children.length) result.push({ type: 'paragraph', children: children.slice(from) });
        return result;
      });
    };
    visit(tree);
  };
}

import { basename } from 'node:path';
import { fromMarkdown } from 'mdast-util-from-markdown';

/** Explicit file deliveries in an assistant's final answer. References to
 * code lines, status evidence and prose citations are not user deliverables. */
export function deliveredFiles(text: string, workspacePath?: string): string[] {
  return deliveredFileReferences(text, workspacePath).map(reference => reference.path);
}

/** Source positions preserve delivery order, including repeated references. */
export function deliveredFileReferences(text: string, workspacePath?: string): { path: string; offset: number }[] {
  const result: { path: string; offset: number }[] = [];
  const tree = fromMarkdown(text);
  const definitions = new Map(tree.children.filter(node => node.type === 'definition').map(node => [node.identifier.toLowerCase(), node.url]));
  const pending = [...tree.children];
  const links = new Map<number, { label: string; raw: string; offset: number }[]>();
  for (let index = 0; index < pending.length; index++) {
    const node = pending[index]!;
    if ('children' in node) pending.push(...node.children as typeof pending);
    if (!['link', 'image', 'linkReference', 'imageReference'].includes(node.type)) continue;
    const raw = 'url' in node ? node.url : 'identifier' in node ? definitions.get(node.identifier.toLowerCase()) : undefined;
    if (typeof raw !== 'string' || node.position?.start.offset === undefined) continue;
    const label = 'alt' in node ? node.alt ?? '' : text.slice(node.position.start.offset, node.position.end.offset).replace(/^\[|\](?:\(|\[)[\s\S]*$/gu, '');
    const line = node.position.start.line;
    links.set(line, [...(links.get(line) ?? []), { label, raw, offset: node.position.start.offset }]);
  }
  let deliverySection = false;
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    if (line.trim() === '') continue;
    const sectionHeading = /^\s*(?:#{1,6}\s*)?(?:\*\*)?(?:下载|交付文件|附件|成果文件|Downloads?|Deliverables?)\s*[:：]?(?:\*\*)?\s*$/i.test(line);
    if (sectionHeading) deliverySection = true;
    else if (!/^\s*(?:[-*+] |\d+[.)] )/u.test(line)) deliverySection = false;
    for (const { label, raw, offset } of (links.get(index + 1) ?? []).sort((a, b) => a.offset - b.offset)) {
      if (/:\d+(?::\d+)?$/u.test(raw)) continue;
      let path = raw.startsWith('sandbox:/') ? raw.slice('sandbox:'.length) : raw;
      if (/^[a-z][a-z\d+.-]*:/iu.test(path) || path.startsWith('#') || /^\/(?:api|files|s)(?:\/|$)/u.test(path)) continue;
      try { path = decodeURIComponent(path); } catch { continue; }
      const canonical = /^(?:\.\/)?deliverables\//u.test(path) || workspacePath !== undefined && path.startsWith(`${workspacePath.replace(/\/$/u, '')}/deliverables/`);
      if (canonical) { result.push({ path, offset }); continue; }
      const cue = /下载|交付|附件|安装包|源码包|导出文件|成果|成品|download|deliver|attachment/iu.test(label)
        || /^\s*(?:下载|交付文件|附件|成果文件|Downloads?|Deliverables?)\s*[:：]/iu.test(line);
      if (!cue && !deliverySection && /(?:^|[\s/_.-])(?:status|evidence|checkpoint)(?:[\s/_.-]|$)|部署状态|截图证据|验证记录/iu.test(`${label} ${path}`)) continue;
      const sourceReference = /\.(?:[cm]?[jt]sx?|py|go|rs|[ch](?:pp)?|css|sql|sh|ya?ml|toml|json)$/iu.test(path);
      const fileLabel = !sourceReference && (label === basename(path) || /^(?:完整)?(?:报告|文档|图片|图表|压缩包|PDF|APK|ZIP|Report|Image|Archive)(?:文件)?$/iu.test(label));
      if (path.startsWith('/') || path.startsWith('./') || /\.[a-z\d]{1,10}$/iu.test(path)) {
        if (deliverySection || cue || fileLabel) result.push({ path, offset });
      }
    }
  }
  return result;
}

/** File paths supplied directly by the user, including pasted attachment paths.
 * Agent read events never participate in this classification. */
export function userFileReferences(text: string): string[] {
  const results = new Set<string>();
  const add = (path: string): void => {
    if (!/^(?:\/(?!\/)|\.\.?\/|\.webdcc\/)/u.test(path) || /[\r\n]/u.test(path)) return;
    if (/\.[\p{L}\d]{1,10}(?::\d+(?::\d+)?)?$/u.test(path) || /\/\.webdcc\/files\/[a-f\d]{2}\/[a-f\d]{64}$/u.test(path)) results.add(path.replace(/:\d+(?::\d+)?$/u, ''));
  };
  const prose = text.replace(/```[^\n]*\n[\s\S]*?```/g, '');
  for (const match of prose.matchAll(/"((?:[^"\\]|\\.)*)"/gu)) {
    try {
      const path: unknown = JSON.parse(match[0]);
      if (typeof path === 'string') add(path);
    } catch { /* Not a JSON quoted path. */ }
  }
  // Consume quoted spans as a unit so paths containing spaces stay intact.
  for (const match of prose.matchAll(/"(?:[^"\\]|\\.)*"|`([^`\n]+)`|\[[^\]\n]*\]\((?:<([^>\n]+)>|([^\s)]+))\)|(?:^|[\s（(])((?:\/(?!\/)|\.\.?\/|\.webdcc\/)[^\s`"<>）)]+)(?=$|[\s）)])/gmu)) {
    const path = match[1] ?? match[2] ?? match[3] ?? match[4];
    if (path) add(path.replace(/[，。；,;]+$/u, ''));
  }
  return [...results];
}

import { isValidElement, type ReactNode } from 'react';

/** Read text without stringifying React elements or changing code whitespace. */
export function extractTextFromChildren(children: ReactNode): string {
  if (typeof children === 'string' || typeof children === 'number' || typeof children === 'bigint') return String(children);
  if (isValidElement<{ children?: ReactNode }>(children)) return extractTextFromChildren(children.props.children);
  if (children !== null && typeof children === 'object' && Symbol.iterator in children) {
    return Array.from(children as Iterable<ReactNode>, extractTextFromChildren).join('');
  }
  return '';
}

/** Count source lines, excluding the single newline appended by Markdown. */
export function extractCodeBlockInfo(node: ReactNode, className?: string): { language: string; lineCount: number } {
  const classes = className ?? (isValidElement<{ className?: string }>(node) ? node.props.className : undefined) ?? '';
  const language = /(?:^|\s)language-([^\s]+)/i.exec(classes)?.[1]?.toLowerCase() ?? 'code';
  const code = extractTextFromChildren(node).replace(/(?:\r\n|\n|\r)$/, '');
  return { language, lineCount: code === '' ? 0 : code.split(/\r\n|\n|\r/).length };
}

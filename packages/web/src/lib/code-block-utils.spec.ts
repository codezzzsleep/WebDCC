import { Fragment, createElement, type ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { diffForDisplay, oversizedDiffPreview } from '../components/DiffPreview.js';
import { HighlightCache } from '../components/Markdown.js';
import { extractCodeBlockInfo, extractTextFromChildren } from './code-block-utils.js';

describe('extractTextFromChildren', () => {
  it.each([
    ['plain text', 'const answer = 42;', 'const answer = 42;'],
    ['whitespace', '\t  first  \n\nsecond\r\n', '\t  first  \n\nsecond\r\n'],
    ['Unicode', '你好 👩‍💻 café', '你好 👩‍💻 café'],
    ['HTML and entities', '<div>&amp; & "quoted"</div>', '<div>&amp; & "quoted"</div>'],
    ['empty text', '', ''],
    ['zero', 0, '0'],
    ['number', 1.25, '1.25'],
    ['bigint', 9007199254740993n, '9007199254740993'],
    ['null', null, ''],
    ['undefined', undefined, ''],
    ['true', true, ''],
    ['false', false, ''],
  ] satisfies [string, ReactNode, string][])('preserves %s', (_name, input, expected) => {
    expect(extractTextFromChildren(input)).toBe(expected);
  });

  it('reads deeply nested syntax spans in order without adding separators', () => {
    const source = createElement('code', null,
      createElement('span', { className: 'line' },
        createElement('span', { style: { color: 'red' } }, 'const'),
        ' ', createElement('span', null, 'answer'), ' = ', 42, ';'),
      '\n', createElement('span', { className: 'line' }, '  console.log(answer);'), '\n');
    expect(extractTextFromChildren(source)).toBe('const answer = 42;\n  console.log(answer);\n');
  });

  it('flattens nested arrays and fragments while ignoring non-rendered children', () => {
    const source = [null, 'a', [false, 0, createElement(Fragment, null, 'b', [undefined, 'c'])], true, 'd'];
    expect(extractTextFromChildren(source)).toBe('a0bcd');
  });

  it('supports reusable iterable children', () => {
    const source = new Set<ReactNode>(['a', createElement('span', null, 'b'), 'c']);
    expect(extractTextFromChildren(source)).toBe('abc');
    expect(extractTextFromChildren(source)).toBe('abc');
  });

  it('does not stringify attributes, absent children, or raw HTML props', () => {
    expect(extractTextFromChildren(createElement('span', { title: 'not code' }))).toBe('');
    expect(extractTextFromChildren(createElement('span', { dangerouslySetInnerHTML: { __html: 'not children' } }))).toBe('');
  });

  it('reads component children without invoking the component', () => {
    function Component(): never { throw new Error('must not render during extraction'); }
    expect(extractTextFromChildren(createElement(Component, null, 'raw code'))).toBe('raw code');
  });

  it('ignores unsupported objects without exposing their string representation', () => {
    const source = { toString() { throw new Error('must not stringify'); } } as unknown as ReactNode;
    expect(extractTextFromChildren(source)).toBe('');
  });
});

describe('extractCodeBlockInfo', () => {
  it.each([
    [undefined, 'code'],
    ['', 'code'],
    ['highlight', 'code'],
    ['not-language-ts', 'code'],
    ['language-', 'code'],
    ['language-ts', 'ts'],
    ['language-TypeScript', 'typescript'],
    ['LANGUAGE-BASH', 'bash'],
    ['highlight language-TSX extra', 'tsx'],
    ['\t language-Python\nextra', 'python'],
    ['language-c++', 'c++'],
    ['language-c#', 'c#'],
    ['language-objective-c', 'objective-c'],
    ['language-custom.lang', 'custom.lang'],
    ['language-js language-ts', 'js'],
  ])('normalizes class %j to %s', (className, expected) => {
    expect(extractCodeBlockInfo('code\n', className)).toEqual({ language: expected, lineCount: 1 });
  });

  it('reads the class and highlighted text from a code element', () => {
    const node = createElement('code', { className: 'extra language-JSON' },
      createElement('span', null, '{'), '\n', createElement('span', null, '  "a": 1'), '\n}\n');
    expect(extractCodeBlockInfo(node)).toEqual({ language: 'json', lineCount: 3 });
  });

  it('gives an explicit className precedence, including an explicit empty class', () => {
    const node = createElement('code', { className: 'language-ts' }, 'code\n');
    expect(extractCodeBlockInfo(node, 'language-bash').language).toBe('bash');
    expect(extractCodeBlockInfo(node, '').language).toBe('code');
  });

  it.each([
    ['', 0],
    ['\n', 0],
    ['\r\n', 0],
    ['first', 1],
    ['first\n', 1],
    ['first\r\n', 1],
    ['first\r', 1],
    ['first\nsecond', 2],
    ['first\nsecond\n', 2],
    ['first\r\nsecond\r\n', 2],
    ['first\rsecond\r', 2],
    ['first\n\n', 2],
    ['first\n\n\n', 3],
    ['\n\n', 2],
    ['first\r\n\r\n', 2],
    ['\nfirst\n', 2],
    ['  \n\t\n', 2],
    ['first\r\nsecond\nthird\r', 3],
  ])('counts source %j as %i lines, removing exactly one final newline', (code, lineCount) => {
    expect(extractCodeBlockInfo(code).lineCount).toBe(lineCount);
  });

  it('handles missing nodes without inventing text', () => {
    expect(extractCodeBlockInfo(null)).toEqual({ language: 'code', lineCount: 0 });
    expect(extractCodeBlockInfo(undefined, 'language-SVG')).toEqual({ language: 'svg', lineCount: 0 });
  });
});

describe('Shiki highlight cache', () => {
  it('reuses a highlight and evicts the oldest insertion at the entry limit', () => {
    const cache = new HighlightCache(2, 1024);
    cache.getOrCreate('light', 'ts\nx', () => 'first');
    cache.getOrCreate('light', 'js\nx', () => 'second');
    expect(cache.getOrCreate('light', 'ts\nx', () => 'unexpected')).toBe('first');
    cache.getOrCreate('light', 'ts\ny', () => 'third');
    expect(cache.get('light', 'ts\nx')).toBeUndefined();
    expect(cache.get('light', 'js\nx')).toBe('second');
    expect(cache.get('light', 'ts\ny')).toBe('third');
  });

  it('counts source and HTML bytes, evicting as many entries as needed without caching oversized results', () => {
    const cache = new HighlightCache(10, 12);
    for (const key of ['a', 'b', 'c']) cache.getOrCreate('dark', key, () => '值');
    expect(cache.get('dark', 'a')).toBe('值');
    cache.getOrCreate('dark', 'xx', () => '😀');
    expect(cache.get('dark', 'a')).toBeUndefined();
    expect(cache.get('dark', 'b')).toBeUndefined();
    expect(cache.get('dark', 'c')).toBe('值');
    expect(cache.getOrCreate('dark', 'zz', () => '12345')).toBe('12345');
    expect(cache.get('dark', 'zz')).toBeUndefined();
    expect(cache.get('dark', 'xx')).toBe('😀');
  });

  it('discards obsolete themes and allows retry after highlighting fails', () => {
    const cache = new HighlightCache(2, 1024);
    cache.getOrCreate('dark', 'ts\nx', () => 'old');
    expect(cache.get('light', 'ts\nx')).toBeUndefined();
    expect(cache.get('dark', 'ts\nx')).toBeUndefined();
    expect(() => cache.getOrCreate('dark', 'ts\nx', () => { throw new Error('failed'); })).toThrow('failed');
    expect(cache.getOrCreate('dark', 'ts\nx', () => 'new')).toBe('new');
  });
});

describe('diff preview budgets', () => {
  it('keeps small native hunks eligible for automatic rendering without changing their source', () => {
    const raw = '@@ -1 +1 @@\n-old\n+new\n';
    expect(oversizedDiffPreview(raw)).toBeUndefined();
    expect(diffForDisplay(raw, 'a.ts')).toBe(`--- a/a.ts\n+++ b/a.ts\n${raw}`);
  });

  it('checks UTF-8 bytes independently of character count, line count and line length', () => {
    const raw = ('界'.repeat(1365) + '\n').repeat(64);
    expect(oversizedDiffPreview(raw)).toBeUndefined();
    expect(oversizedDiffPreview(raw + 'x')).toBe(raw.slice(0, 16 * 1024));
  });

  it.each(['\n', '\r\n', '\r'])('counts %j once and preserves line endings in the bounded prefix', eol => {
    const raw = ('x' + eol).repeat(2000);
    expect(oversizedDiffPreview(raw)).toBeUndefined();
    expect(oversizedDiffPreview(raw + 'y')).toBe(('x' + eol).repeat(199) + 'x');
  });

  it('gates long lines and avoids splitting surrogate pairs in a large preview', () => {
    const line = 'a'.repeat(4096);
    expect(oversizedDiffPreview(line + '\n' + line)).toBeUndefined();
    expect(oversizedDiffPreview(line + 'a')).toBe(line + 'a');
    const prefix = 'x'.repeat(16 * 1024 - 1);
    expect(oversizedDiffPreview(prefix + '😀' + 'y'.repeat(1024 * 1024))).toBe(prefix);
  });
});

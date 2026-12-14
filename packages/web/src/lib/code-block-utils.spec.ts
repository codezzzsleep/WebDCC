import { Fragment, createElement, type ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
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

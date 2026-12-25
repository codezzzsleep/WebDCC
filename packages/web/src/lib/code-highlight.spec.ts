import { describe, expect, it } from 'vitest';
import { createHighlighter } from 'shiki';
import { highlightCode, PLAINTEXT_LANGUAGE } from './code-highlight.js';

const diagram = '┌────┐\n│ ab │\n└────┘';

describe('highlightCode', () => {
  it('keeps the requested language when the highlighter knows it', async () => {
    const highlighter = await createHighlighter({ themes: ['github-light'], langs: ['ts'] });
    const html = highlightCode(highlighter, 'const value = 1;', 'ts', 'github-light');
    expect(html).toContain('shiki');
    expect(html).toContain('const');
  });

  it('renders an unknown language as plain text instead of failing', async () => {
    const highlighter = await createHighlighter({ themes: ['github-light'], langs: ['ts'] });
    expect(() => highlighter.codeToHtml(diagram, { lang: 'ascii', theme: 'github-light' })).toThrow();
    const html = highlightCode(highlighter, diagram, 'ascii', 'github-light');
    expect(html).toContain('shiki');
    expect(html).toContain('┌────┐');
  });

  it('retries with the plain-text language', () => {
    const languages: string[] = [];
    const highlighter = {
      codeToHtml: (code: string, options: { lang: string; theme: string }): string => {
        languages.push(options.lang);
        if (options.lang !== PLAINTEXT_LANGUAGE) throw new Error(`Language \`${options.lang}\` not found`);
        return `<pre class="shiki">${code}</pre>`;
      },
    };
    expect(highlightCode(highlighter, diagram, 'ascii', 'github-light')).toContain('shiki');
    expect(languages).toEqual(['ascii', PLAINTEXT_LANGUAGE]);
  });

  it('propagates failures when plain text cannot be highlighted either', () => {
    const highlighter = { codeToHtml: (): string => { throw new Error('highlighter unavailable'); } };
    expect(() => highlightCode(highlighter, diagram, 'ts', 'github-light')).toThrow('highlighter unavailable');
  });
});

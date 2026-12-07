import { expect, it } from 'vitest';
import { shellFiles } from '../pwa-shell.js';

it('keeps the static entry graph, styles and assets without prefetching lazy syntax bundles', () => {
  expect([...shellFiles({
    'index.html': { file: 'assets/index.js', isEntry: true, imports: ['shared'], css: ['assets/app.css'], assets: ['assets/logo.svg'] },
    shared: { file: 'assets/shared.js', imports: ['nested'] },
    nested: { file: 'assets/nested.js', imports: ['shared'], css: ['assets/nested.css'] },
    syntax: { file: 'assets/shiki.js', imports: ['grammar'] },
    grammar: { file: 'assets/typescript.js' },
  })]).toEqual(['assets/index.js', 'assets/app.css', 'assets/logo.svg', 'assets/shared.js', 'assets/nested.js', 'assets/nested.css']);
});

it('rejects an incomplete shell graph instead of publishing a partial offline shell', () => {
  expect(() => shellFiles({})).toThrow('entry is missing');
  expect(() => shellFiles({ index: { file: 'index.js', isEntry: true, imports: ['missing'] } })).toThrow('dependency');
});

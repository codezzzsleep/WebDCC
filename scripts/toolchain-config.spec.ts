import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { ESLint } from 'eslint';
import ts from 'typescript';
import { afterAll, beforeAll, expect, it } from 'vitest';

const sourceRoot = resolve(import.meta.dirname, '..');
let root: string;
let eslint: ESLint;

async function write(path: string, contents: string): Promise<void> {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), contents);
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'wdcc-toolchain-'));
  for (const path of [
    'eslint.config.js', 'tsconfig.base.json', 'tsconfig.scripts.json',
    'packages/web/tsconfig.json', 'packages/web/tsconfig.node.json',
  ]) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await copyFile(join(sourceRoot, path), join(root, path));
  }
  await symlink(join(sourceRoot, 'node_modules'), join(root, 'node_modules'), 'dir');
  await symlink(join(sourceRoot, 'packages/web/node_modules'), join(root, 'packages/web/node_modules'), 'dir');
  await write('package.json', '{"type":"module"}');
  await write('packages/server/tsconfig.json', JSON.stringify({
    extends: '../../tsconfig.base.json', include: ['src/**/*.ts'],
  }));
  await write('scripts/build-server.ts', 'export const building = true;');
  await write('vitest.config.ts', 'export const cwd = process.cwd();');
  await write('packages/web/vite.config.ts', 'export const cwd = process.cwd();');
  await write('packages/web/src/index.ts', 'export const href = window.location.href;');
  const bad = `declare const run: () => Promise<void>;
declare const onReady: (callback: () => void) => void;
run();
void run();
onReady(async () => { await run(); });
`;
  for (const directory of ['resources', 'control-api', 'tasks', 'scheduler']) {
    await write(`packages/server/src/${directory}/probe.ts`, bad);
  }
  await write('packages/server/src/legacy.ts', bad);
  await write('packages/server/src/tasks/handled.ts', `declare const run: () => Promise<void>;
declare const onReady: (callback: () => void) => void;
export async function apply(): Promise<void> { await run(); }
export function forward(): Promise<void> { return run(); }
onReady(() => { run().catch(() => { /* rejection handled by the owner */ }); });
// eslint-disable-next-line @typescript-eslint/no-floating-promises -- owner tracks rejection through its separate receipt
void run();
`);
  eslint = new ESLint({ cwd: root, overrideConfigFile: join(root, 'eslint.config.js') });
});

afterAll(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

it.each(['resources', 'control-api', 'tasks', 'scheduler'])('rejects lost promises and async void callbacks in %s', async directory => {
  const [result] = await eslint.lintFiles([`packages/server/src/${directory}/probe.ts`]);
  expect(result?.messages.map(message => message.ruleId)).toEqual([
    '@typescript-eslint/no-floating-promises',
    '@typescript-eslint/no-floating-promises',
    '@typescript-eslint/no-misused-promises',
  ]);
  expect(result?.errorCount).toBe(3);
  expect(result?.warningCount).toBe(0);
});

it('accepts await, return, rejection handling and a documented local exemption', async () => {
  const [result] = await eslint.lintFiles(['packages/server/src/tasks/handled.ts']);
  expect(result?.messages).toEqual([]);
});

it('keeps legacy promise adoption incremental', async () => {
  const [result] = await eslint.lintFiles(['packages/server/src/legacy.ts']);
  expect(result?.messages).toEqual([]);
});

it.each(['scripts/build-server.ts', 'vitest.config.ts', 'packages/web/vite.config.ts'])('checks promises in build config %s', async filePath => {
  const [result] = await eslint.lintText('Promise.resolve();', { filePath: join(root, filePath) });
  expect(result?.messages.map(message => message.ruleId)).toEqual(['@typescript-eslint/no-floating-promises']);
});

it('rejects stale promise exemptions as errors', async () => {
  const [result] = await eslint.lintText(`// eslint-disable-next-line @typescript-eslint/no-floating-promises -- obsolete exemption
export const ready = true;
`, { filePath: join(root, 'packages/server/src/tasks/handled.ts') });
  expect(result?.errorCount).toBe(1);
  expect(result?.warningCount).toBe(0);
  expect(result?.messages[0]?.message).toContain('Unused eslint-disable directive');
});

function diagnostics(configPath: string): readonly ts.Diagnostic[] {
  const config = ts.readConfigFile(join(root, configPath), ts.sys.readFile);
  if (config.error) return [config.error];
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(join(root, configPath)), undefined, join(root, configPath));
  return [...parsed.errors, ...ts.getPreEmitDiagnostics(ts.createProgram(parsed.fileNames, parsed.options))];
}

it('checks Node build configs without exposing DOM globals, and keeps the web project browser-only', async () => {
  expect(diagnostics('tsconfig.scripts.json')).toEqual([]);
  expect(diagnostics('packages/web/tsconfig.node.json')).toEqual([]);
  expect(diagnostics('packages/web/tsconfig.json')).toEqual([]);

  await write('vitest.config.ts', 'export const href = window.location.href;');
  await write('packages/web/vite.config.ts', 'export const href = document.location.href;');
  await write('packages/web/src/index.ts', 'export const cwd = process.cwd();');
  for (const [config, global] of [
    ['tsconfig.scripts.json', 'window'],
    ['packages/web/tsconfig.node.json', 'document'],
    ['packages/web/tsconfig.json', 'process'],
  ] as const) {
    const errors = diagnostics(config);
    expect(errors).toHaveLength(1);
    expect(ts.flattenDiagnosticMessageText(errors[0]!.messageText, '\n')).toContain(`Cannot find name '${global}'`);
  }
});

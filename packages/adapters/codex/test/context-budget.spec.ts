import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { readContextBudget, resolveContextBudget } from '../src/context-budget.js';
import catalogs from '../src/context-models.json' with { type: 'json' };
import type { JsonRpcStdio } from '../src/rpc.js';

const catalog = catalogs['0.172.0'];
it('separates the frozen native model window, usable budget and compaction rule', () => {
  expect(resolveContextBudget('gpt-6.1-sol', '0.172.0', {}, catalog, 'bundled-native')).toMatchObject({
    modelWindowTokens: 500000, usableBudgetTokens: 475000, autoCompactTokens: 450000,
    autoCompactScope: 'total', windowConfigured: false, compactionConfigured: false,
  });
  expect(resolveContextBudget('unknown-model', '0.172.0', {}, catalog, 'bundled-native')).toBeUndefined();
  expect(resolveContextBudget('toString', '0.172.0', {}, catalog, 'bundled-native')).toBeUndefined();
  expect(resolveContextBudget('gpt-6.1-sol', 'unknown-version', {}, undefined, 'bundled-native')).toBeUndefined();
});

it('honors native override caps and the separate body-after-prefix compaction scope', () => {
  const config = { model_context_window: 1000000, model_auto_compact_token_limit: 900000 };
  expect(resolveContextBudget('gpt-6.1-sol', '0.172.0', config, catalog, 'bundled-native')).toMatchObject({
    modelWindowTokens: 872000, usableBudgetTokens: 828400, autoCompactTokens: 784800,
    windowConfigured: true, compactionConfigured: true,
  });
  expect(resolveContextBudget('gpt-6.1-sol', '0.172.0', { ...config, model_auto_compact_token_limit_scope: 'body_after_prefix' }, catalog, 'bundled-native'))
    .toMatchObject({ autoCompactTokens: 900000, autoCompactScope: 'body_after_prefix' });
});

it('reads only native configuration and gives configured catalogs precedence over caches and bundled defaults', async () => {
  const home = await mkdtemp(join(tmpdir(), 'context-budget-'));
  const calls: string[] = [];
  const config: Record<string, unknown> = {};
  const rpc = { nativeVersion: '0.172.0', request: async (method: string) => {
    calls.push(method); return { config, origins: {}, layers: null };
  } } as unknown as JsonRpcStdio;
  const options = { model: 'gpt-6.1-sol', nativeVersion: '0.172.0', cwd: home, codexHome: home };
  const custom = { models: [{ slug: 'gpt-6.1-sol', context_window: 300000, effective_context_window_percent: 80, auto_compact_token_limit: 200000 }] };
  try {
    expect(await readContextBudget(rpc, options)).toMatchObject({ modelWindowTokens: 500000, catalogSource: 'bundled-native' });
    await writeFile(join(home, 'models_cache.json'), JSON.stringify({ ...custom, client_version: 'old-version' }));
    expect(await readContextBudget(rpc, options)).toBeUndefined();
    await writeFile(join(home, 'models_cache.json'), JSON.stringify({ ...custom, client_version: '0.172.0' }));
    expect(await readContextBudget(rpc, options)).toMatchObject({ modelWindowTokens: 300000, usableBudgetTokens: 240000, autoCompactTokens: 200000, catalogSource: 'native-cache' });
    await mkdir(join(home, 'catalog'));
    const path = join(home, 'catalog/models.json');
    await writeFile(path, JSON.stringify({ models: [{ slug: 'gpt-6.1-sol', context_window: 100000 }] }));
    expect(await readContextBudget(rpc, { ...options, configuredCatalog: path })).toMatchObject({ modelWindowTokens: 100000, usableBudgetTokens: 95000, catalogSource: 'configured-catalog' });
    config['model_catalog_json'] = join(home, 'missing-configured-catalog.json');
    await expect(readContextBudget(rpc, options)).rejects.toThrow();
    expect(new Set(calls)).toEqual(new Set(['config/read']));
  } finally { await rm(home, { recursive: true, force: true }); }
});

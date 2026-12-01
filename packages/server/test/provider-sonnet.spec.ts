import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { ClaudeAdapter } from '../../adapters/claude/src/adapter.js';
import { createTestApp } from './helpers.js';
import { openDb } from '../src/db.js';
import { Store } from '../src/store.js';
import { importFromClaude } from '../src/provider-import.js';

it('keeps an existing native Sonnet setting inherited instead of pinning it as a platform override', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sonnet-inherit-'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', root);
  try {
    const path = join(root, 'settings.json');
    const raw = JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://native.invalid', ANTHROPIC_DEFAULT_SONNET_MODEL: 'native-sonnet' } });
    await writeFile(path, raw);
    const provider = (await importFromClaude())[0];
    expect(provider?.models).toContain('native-sonnet');
    expect(provider).not.toHaveProperty('claudeSonnetModel');
    expect(await readFile(path, 'utf8')).toBe(raw);
  } finally { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); }
});

it('persists a Provider-scoped Sonnet alias and launches Claude with native subagent defaults intact', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sonnet-provider-'));
  const path = join(root, 'state.sqlite');
  const ctx = await createTestApp({}, undefined, {}, { dbPath: path });
  let closed = false;
  try {
    const headers = { cookie: ctx.cookie };
    const response = await ctx.app.inject({ method: 'POST', url: '/api/providers', headers, payload: {
      name: 'Claude route', baseUrl: 'https://claude.invalid', protocols: ['anthropic-messages'], models: ['provider-opus'],
      apiKey: 'fixture-key', claudeSonnetModel: '  provider-sonnet  ',
    } });
    expect(response.statusCode).toBe(200);
    const provider = response.json<{ id: string; claudeSonnetModel: string }>();
    expect(provider.claudeSonnetModel).toBe('provider-sonnet');
    const update = (payload: object) => ctx.app.inject({ method: 'PATCH', url: `/api/providers/${provider.id}`, headers, payload });
    expect((await update({ name: 'Renamed', models: ['provider-opus', 'provider-sonnet'] })).statusCode).toBe(200);
    const adapter = new ClaudeAdapter();
    const spec = adapter.buildLaunchSpec({ sessionId: 'test', cwd: root, providerId: provider.id, provider: ctx.manager.optionsProvider(provider.id), model: 'provider-opus' });
    expect(spec.env).toMatchObject({ ANTHROPIC_MODEL: 'provider-opus', ANTHROPIC_DEFAULT_SONNET_MODEL: 'provider-sonnet', ANTHROPIC_BASE_URL: 'https://claude.invalid' });
    expect(spec.env).not.toHaveProperty('CLAUDE_CODE_SUBAGENT_MODEL');
    expect(spec.env).not.toHaveProperty('CLAUDE_CODE_SUBAGENT_MODEL_FORCE');
    expect(spec.sdkOptions).toMatchObject({ model: 'provider-opus', systemPrompt: { type: 'preset', preset: 'claude_code' }, settingSources: ['user', 'project', 'local'], settings: { env: spec.env } });
    const other = ctx.store.createProvider({ id: 'other', name: 'Other', baseUrl: 'https://other.invalid', protocols: ['anthropic-messages'], models: [], secretRef: 'none', codexCatalogPath: null });
    expect(adapter.buildLaunchSpec({ sessionId: 'other', cwd: root, providerId: other.id, provider: ctx.manager.optionsProvider(other.id) }).env).not.toHaveProperty('ANTHROPIC_DEFAULT_SONNET_MODEL');
    for (const value of [42, {}, 'bad\nmodel', 'x'.repeat(257)]) expect((await update({ claudeSonnetModel: value })).statusCode).toBe(400);
    expect(ctx.manager.optionsProvider(provider.id)?.claudeSonnetModel).toBe('provider-sonnet');
    await ctx.close(); closed = true;
    const db = openDb(path);
    try {
      // Database readback verifies the persistent mapping independently of the original registry.
      expect(new Store(db).getProvider(provider.id)?.claudeSonnetModel).toBe('provider-sonnet');
    } finally { db.close(); }
  } finally { if (!closed) await ctx.close(); await rm(root, { recursive: true, force: true }); }
});

it('clears only the platform Sonnet mapping and rejects use on a non-Claude Provider', async () => {
  const ctx = await createTestApp();
  try {
    const headers = { cookie: ctx.cookie };
    const create = (protocols: string[], claudeSonnetModel: unknown) => ctx.app.inject({ method: 'POST', url: '/api/providers', headers,
      payload: { name: 'mapping', baseUrl: 'https://fixture.invalid', protocols, models: ['opus'], claudeSonnetModel } });
    expect((await create(['openai-responses'], 'sonnet-id')).statusCode).toBe(400);
    const provider = (await create(['anthropic-messages'], 'sonnet-id')).json<{ id: string }>();
    const update = await ctx.app.inject({ method: 'PATCH', url: `/api/providers/${provider.id}`, headers, payload: { claudeSonnetModel: null } });
    expect(update.statusCode).toBe(200);
    expect(update.json()).not.toHaveProperty('claudeSonnetModel');
    const adapter = new ClaudeAdapter({ env: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'native-sonnet', CLAUDE_CODE_SUBAGENT_MODEL: 'native-choice' } });
    const spec = adapter.buildLaunchSpec({ sessionId: 'cleared', cwd: ctx.dataDir, providerId: provider.id, provider: ctx.manager.optionsProvider(provider.id), model: 'opus' });
    expect(spec.env).toMatchObject({ ANTHROPIC_MODEL: 'opus', ANTHROPIC_DEFAULT_SONNET_MODEL: 'native-sonnet', CLAUDE_CODE_SUBAGENT_MODEL: 'native-choice' });
    expect(spec.sdkOptions.settings).toEqual({ env: { ANTHROPIC_BASE_URL: 'https://fixture.invalid', ANTHROPIC_AUTH_TOKEN: '', ANTHROPIC_API_KEY: '', ANTHROPIC_MODEL: 'opus' } });
  } finally { await ctx.close(); }
});

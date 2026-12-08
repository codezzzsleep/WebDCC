import { expect, it, vi } from 'vitest';
const sdk = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: sdk.query }));
import { ClaudeAdapter } from '../src/adapter.js';
it('preserves SDK model resolution and explicit false capability values without submitting input', async () => {
  const close = vi.fn();
  sdk.query.mockReturnValue({ supportedModels: async () => [{ value: 'alias', displayName: 'SDK label', description: 'SDK description',
    resolvedModel: 'resolved-id', supportsFastMode: false, supportsAdaptiveThinking: true }], close });
  const adapter = new ClaudeAdapter();
  expect(await adapter.listModels(null)).toMatchObject([{ id: 'alias', description: 'SDK description', resolvedModel: 'resolved-id',
    supportsFastMode: false, supportsAdaptiveThinking: true }]);
  expect(close).toHaveBeenCalledOnce();
  expect(sdk.query).toHaveBeenCalledOnce();
});


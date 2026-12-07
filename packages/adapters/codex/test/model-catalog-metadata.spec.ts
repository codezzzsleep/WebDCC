import { afterEach, expect, it, vi } from 'vitest';
import { CodexAdapter } from '../src/adapter.js';
import { JsonRpcStdio } from '../src/rpc.js';
afterEach(() => vi.restoreAllMocks());
it('preserves actual Codex catalog metadata and closes the read-only observer', async () => {
  const model = { id: 'catalog-id', model: 'native-model', upgrade: null, upgradeInfo: null,
    availabilityNux: { message: 'Native availability copy' }, displayName: 'Native label', description: 'Native description',
    modelSpecialty: 'Native specialty', hidden: false, supportedReasoningEfforts: [{ reasoningEffort: 'low', description: 'Low' }],
    defaultReasoningEffort: 'low', inputModalities: ['text'], supportsPersonality: false, multiAgentVersion: null,
    additionalSpeedTiers: [], serviceTiers: [{ id: 'priority', name: 'Priority', description: 'Native tier' }],
    defaultServiceTier: 'priority', availableAccessPrograms: null, isDefault: true };
  const request = vi.fn(async (method: string) => method === 'initialize'
    ? { userAgent: 'controlled', codexHome: '/tmp/catalog-only', platformFamily: 'unix', platformOs: 'linux' }
    : { data: [model], nextCursor: null });
  const kill = vi.fn(async () => undefined);
  vi.spyOn(JsonRpcStdio, 'start').mockReturnValue({ request, notify: vi.fn(), kill, nativeVersion: '0.173.0' } as unknown as JsonRpcStdio);
  const adapter = new CodexAdapter();
  vi.spyOn(adapter, 'probe').mockResolvedValue({ installed: true, version: '0.173.0', pinnedVersion: '0.167.0', compatible: true, auth: 'unknown' });
  expect(await adapter.listModels(null)).toMatchObject([{ id: 'native-model', label: 'Native label', description: 'Native description',
    specialty: 'Native specialty', availabilityMessage: 'Native availability copy', serviceTiers: model.serviceTiers,
    defaultServiceTier: 'priority' }]);
  expect(request.mock.calls.map(([method]) => method)).toEqual(['initialize', 'model/list']);
  expect(kill).toHaveBeenCalledOnce();
});


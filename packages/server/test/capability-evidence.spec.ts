import { expect, it } from 'vitest';
import type { CapabilityEvidenceIdentity, CapabilityEvidenceRecord, ProbeResult } from '@webdcc/protocol';
import { CodexAdapter } from '../../adapters/codex/src/adapter.js';
import { assessCapabilityEvidence } from '../src/capability-evidence.js';
import { CapabilityRegistry } from '../src/capability-registry.js';
import { createTestApp } from './helpers.js';

const identity: CapabilityEvidenceIdentity = {
  sourceCommit: 'captured-commit', sourceFingerprint: 'executable-source-one', nativeVersion: '0.177.0', schemaHash: 'schema-one', databaseSchemaVersion: 18,
  configurationFingerprint: 'config-one', target: { hostId: 'host-one', os: 'linux', profile: 'controlled-profile', hostFingerprint: 'host-release-one', connectionRevision: 'connection-one' },
};
const record = (patch: Partial<CapabilityEvidenceRecord> = {}): CapabilityEvidenceRecord => ({
  id: 'controlled-evidence', capabilityId: 'codex.thread', agent: 'codex', methods: ['thread/start'], layer: 'live-provider', route: 'structured', result: 'passed',
  observedAt: '2026-12-11T08:00:00Z', reference: 'docs/acceptance/controlled-report.json', identity: structuredClone(identity), ...patch,
});
const assess = (records: CapabilityEvidenceRecord[], current = identity) => assessCapabilityEvidence(records, 'codex.thread', 'codex', ['thread/start'], current);

it('requires complete exact source, protocol, configuration and target bindings; keeps stale records visible', () => {
  expect(assess([record()])).toMatchObject({ structuredVerified: true, nativeVerified: 'passed', evidenceAssessments: [{ applicability: 'current' }] });
  const changes: [string, CapabilityEvidenceIdentity][] = [
    ['sourceFingerprint', { ...identity, sourceFingerprint: 'changed-source' }],
    ['nativeVersion', { ...identity, nativeVersion: '0.173.0' }],
    ['schemaHash', { ...identity, schemaHash: 'changed-schema' }],
    ['databaseSchemaVersion', { ...identity, databaseSchemaVersion: 19 }],
    ['configurationFingerprint', { ...identity, configurationFingerprint: 'changed-config' }],
    ...Object.keys(identity.target).map(key => [`target.${key}`, { ...identity, target: { ...identity.target, [key]: 'changed-target' } }] as [string, CapabilityEvidenceIdentity]),
  ];
  for (const [field, current] of changes) {
    const result = assess([record()], current);
    expect(result.nativeVerified, field).toBe('unknown');
    expect(result.structuredVerified, field).toBe(false);
    expect(result.evidenceAssessments[0], field).toMatchObject({ applicability: 'stale', mismatches: [field] });
  }
  // A report's captured commit stays as provenance across docs-only registration;
  // changing executable content, above, always invalidates it.
  expect(assess([record()], { ...identity, sourceCommit: 'docs-only-registration' }).nativeVerified).toBe('passed');
  expect(assess([record()], { ...identity, sourceFingerprint: null }).evidenceAssessments[0]?.applicability).toBe('unbound');
  expect(assess([record({ identity: { ...identity, nativeVersion: null } })]).nativeVerified).toBe('unknown');
  expect(assess([record({ methods: ['thread/start', 'thread/read'] })]).nativeVerified).toBe('unknown');
  expect(assess([record({ reference: 'docs/../private.json' })]).evidenceAssessments[0]?.applicability).toBe('unbound');
});

it('keeps source, controlled native, replay and deployment passes separate from real native acceptance', () => {
  const records = (['source', 'browser', 'native-controlled', 'captured-real-replay', 'deployment'] as const).map(layer => record({ id: layer, layer }));
  const result = assess(records);
  expect(result.nativeVerified).toBe('unknown');
  expect(result.structuredVerified).toBe(false);
  expect(result.verificationByLayer['captured-real-replay']).toBe('passed');
  expect(assess([...records, record({ result: 'not-triggered' })]).nativeVerified).toBe('not-triggered');
  const conflict = assess([record(), record({ id: 'failure', route: 'fallback', result: 'failed' })]);
  expect(conflict).toMatchObject({ nativeVerified: 'failed', structuredVerified: false, fallbackVerified: false });
  expect(assess([record({ route: 'fallback' })])).toMatchObject({ nativeVerified: 'passed', structuredVerified: false, fallbackVerified: true });
});

it('refreshes environment-bound registry evidence after configuration, version, Host and connection changes', async () => {
  const ctx = await createTestApp();
  try {
    const adapter = new CodexAdapter();
    let probe: ProbeResult = { installed: true, version: '0.177.0', pinnedVersion: '0.167.0', compatible: true, auth: 'ok', runtimeContext: {
      hostId: 'controlled-host', source: 'local-process', status: 'observed', os: 'linux', hostFingerprint: 'controlled-release',
      profile: { scope: 'controlled', identity: 'controlled-profile', status: 'observed' }, connectionRevision: 'generation-one',
    } };
    adapter.probe = async () => probe;
    ctx.manager.registerAdapter(adapter);
    ctx.store.createProvider({ id: 'evidence-provider', name: 'Controlled', baseUrl: 'https://controlled.example.test', models: ['model'], protocols: ['openai-responses'], secretRef: 'secret-reference-one' });
    const options = { sourceCommit: 'captured-commit', sourceFingerprint: 'source-one', records: [] as CapabilityEvidenceRecord[] };
    const registry = new CapabilityRegistry(ctx.store, ctx.manager, options);
    const baseline = await registry.snapshot();
    const current = baseline.runtimes.find(runtime => runtime.agent === 'codex')?.evidenceIdentity;
    const capability = baseline.capabilities.find(value => value.agent === 'codex' && value.implementationStatus === 'complete');
    if (current === undefined || capability === undefined) throw new Error('Missing controlled capability');
    options.records.push(record({ capabilityId: capability.id, methods: capability.methods, identity: current }));
    const accepted = await registry.snapshot();
    expect(accepted.capabilities.find(value => value.id === capability.id)).toMatchObject({ structuredImplemented: true, structuredVerified: true, nativeVerified: 'passed' });
    expect((await registry.snapshot()).revision).toBe(accepted.revision);
    expect(JSON.stringify(accepted)).not.toContain('secret-reference-one');
    ctx.store.updateProvider('evidence-provider', { secretRef: 'secret-reference-two' });
    const changed = await registry.snapshot();
    expect(changed.revision).not.toBe(accepted.revision);
    expect(changed.capabilities.find(value => value.id === capability.id)).toMatchObject({ structuredVerified: false, nativeVerified: 'unknown', evidenceAssessments: [{ applicability: 'stale', mismatches: ['configurationFingerprint'] }] });
    await expect(registry.assertRevision(accepted.revision)).rejects.toMatchObject({ code: 'capability-stale' });
    ctx.store.updateProvider('evidence-provider', { secretRef: 'secret-reference-one' });
    for (const patch of [ { version: '0.173.0' }, { auth: 'missing' as const },
      { runtimeContext: { ...probe.runtimeContext!, hostId: 'host-two' } },
      { runtimeContext: { ...probe.runtimeContext!, connectionRevision: 'generation-two' } },
    ]) {
      const previous = probe; probe = { ...probe, ...patch };
      expect((await registry.snapshot()).capabilities.find(value => value.id === capability.id)?.nativeVerified).toBe('unknown');
      probe = previous;
    }
    expect((await registry.snapshot()).capabilities.find(value => value.id === capability.id)?.nativeVerified).toBe('passed');
    const development = await new CapabilityRegistry(ctx.store, ctx.manager).snapshot();
    expect(development.evidenceContext?.sourceFingerprint).toBeNull();
    expect(development.productCapabilities?.find(value => value.id === 'tasks')?.targets.every(value => value.support === 'planned')).toBe(true);
  } finally { await ctx.close(); }
});

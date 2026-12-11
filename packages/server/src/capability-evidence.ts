import type { CapabilityEvidenceAssessment, CapabilityEvidenceIdentity, CapabilityEvidenceLayer, CapabilityEvidenceRecord, CapabilityVerification } from '@webdcc/protocol';

const known = (value: unknown): boolean => typeof value === 'string' && value.trim() !== '' && !['unknown', 'unverified'].includes(value.trim().toLowerCase());
const sameMethods = (left: string[], right: string[]): boolean => left.length > 0 && new Set(left).size === left.length && [...left].sort().join('\0') === [...right].sort().join('\0');
const layers: CapabilityEvidenceLayer[] = ['source', 'browser', 'native-controlled', 'captured-real-replay', 'live-provider', 'deployment'];

/** Evidence is a reviewed source artifact, not a model-supplied claim or an issue counter. */
export function assessCapabilityEvidence(records: readonly CapabilityEvidenceRecord[], capabilityId: string, agent: CapabilityEvidenceRecord['agent'], methods: string[], current: CapabilityEvidenceIdentity) {
  const evidenceAssessments: CapabilityEvidenceAssessment[] = records.filter(record => record.capabilityId === capabilityId && record.agent === agent).map(record => {
    const mismatches: string[] = [];
    let unbound = false;
    const compare = (key: string, recorded: unknown, observed: unknown): void => {
      if (!known(recorded) || !known(observed)) { unbound = true; mismatches.push(key); }
      else if (recorded !== observed) mismatches.push(key);
    };
    // Evidence registration is a docs-only commit. Executable-source equality
    // comes from the build fingerprint, avoiding a self-referential commit hash.
    if (!known(record.identity.sourceCommit)) { unbound = true; mismatches.push('sourceCommit'); }
    compare('sourceFingerprint', record.identity.sourceFingerprint, current.sourceFingerprint);
    compare('nativeVersion', record.identity.nativeVersion, current.nativeVersion);
    compare('schemaHash', record.identity.schemaHash, current.schemaHash);
    compare('configurationFingerprint', record.identity.configurationFingerprint, current.configurationFingerprint);
    if (record.identity.databaseSchemaVersion !== current.databaseSchemaVersion) mismatches.push('databaseSchemaVersion');
    for (const key of ['hostId', 'os', 'profile', 'hostFingerprint', 'connectionRevision'] as const) compare(`target.${key}`, record.identity.target[key], current.target[key]);
    if (!sameMethods(record.methods, methods)) mismatches.push('methods');
    if (!known(record.id) || !Number.isFinite(Date.parse(record.observedAt)) || !/^docs\/[a-zA-Z0-9_./-]+$/.test(record.reference) || record.reference.split('/').includes('..')) {
      unbound = true; mismatches.push('provenance');
    }
    const { identity: _identity, ...summary } = record;
    return { ...summary, applicability: unbound ? 'unbound' : mismatches.length > 0 ? 'stale' : 'current', mismatches };
  });
  // A later pass does not silently erase an unresolved failure. Remove/replace a
  // record only through a reviewed evidence update, retaining its original report.
  const status = (layer: CapabilityEvidenceLayer, route?: CapabilityEvidenceRecord['route']): CapabilityVerification => {
    const currentRecords = evidenceAssessments.filter(record => record.applicability === 'current' && record.layer === layer && (route === undefined || record.route === route));
    for (const result of ['failed', 'blocked', 'not-triggered', 'passed'] as const) if (currentRecords.some(record => record.result === result)) return result;
    return 'unknown';
  };
  const verificationByLayer = Object.fromEntries(layers.map(layer => [layer, status(layer)])) as Record<CapabilityEvidenceLayer, CapabilityVerification>;
  return { evidenceAssessments, verificationByLayer, nativeVerified: status('live-provider'),
    structuredVerified: status('live-provider') === 'passed' && status('live-provider', 'structured') === 'passed',
    fallbackVerified: status('live-provider') === 'passed' && status('live-provider', 'fallback') === 'passed' };
}

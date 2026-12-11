import type { AgentId, NativeRuntimeContext, ProbeResult } from './adapter.js';
import type { RuntimeIdentity } from './runtime.js';

export type NativeAvailability = 'available' | 'environment-blocked' | 'not-applicable' | 'unknown';
export type ApiExposure = 'public' | 'experimental' | 'unsupported-in-api' | 'unverified';
export interface NativeMethodInventoryEntry {
  agent: AgentId;
  method: string;
  role: 'action' | 'observation' | 'internal';
  capabilityId: string;
  reason?: string;
}
export interface CapabilityMethodImplementation {
  method: string;
  /** Source wiring; acceptance and runtime availability are independent. */
  structuredImplemented: boolean;
  sourceRefs: string[];
}
export type CapabilityEvidenceLayer = 'source' | 'browser' | 'native-controlled' | 'captured-real-replay' | 'live-provider' | 'deployment';
export type CapabilityVerification = 'unknown' | 'passed' | 'failed' | 'blocked' | 'not-triggered';
/** Exact observed binding. Null means unknown, never a wildcard. */
export interface CapabilityEvidenceIdentity {
  sourceCommit: string | null;
  sourceFingerprint: string | null;
  nativeVersion: string | null;
  schemaHash: string;
  databaseSchemaVersion: number;
  configurationFingerprint: string;
  target: {
    hostId: string;
    os: string;
    profile: string;
    hostFingerprint: string | null;
    connectionRevision: string | null;
  };
}
export interface CapabilityEvidenceRecord {
  id: string;
  capabilityId: string;
  agent: AgentId;
  methods: string[];
  layer: CapabilityEvidenceLayer;
  route: 'structured' | 'fallback';
  result: Exclude<CapabilityVerification, 'unknown'>;
  observedAt: string;
  /** Repository-relative redacted report reference; never a token or signed URL. */
  reference: string;
  identity: CapabilityEvidenceIdentity;
}
export interface CapabilityEvidenceAssessment extends Omit<CapabilityEvidenceRecord, 'identity'> {
  applicability: 'current' | 'stale' | 'unbound';
  mismatches: string[];
}
export interface ProductCapability {
  id: string;
  title: string;
  support: 'partial' | 'planned';
  reason: string;
  targets: { agent: AgentId; support: 'partial' | 'planned'; limitation: string }[];
  sourceRefs: string[];
  taskRefs: string[];
}
export interface Capability {
  id: string;
  agent: AgentId;
  title: string;
  methods: string[];
  nativeAvailability: NativeAvailability;
  apiExposure: ApiExposure;
  structuredImplemented: boolean;
  /** Optional for snapshots persisted before method-level source coverage. */
  implementationStatus?: 'complete' | 'partial' | 'unmapped';
  methodImplementations?: CapabilityMethodImplementation[];
  structuredVerified: boolean;
  fallbackVerified: boolean;
  reason: string;
  evidence: string[];
  /** Live-provider verification only. Controlled/replay/source evidence stays separate. */
  nativeVerified?: CapabilityVerification;
  verificationByLayer?: Partial<Record<CapabilityEvidenceLayer, CapabilityVerification>>;
  evidenceAssessments?: CapabilityEvidenceAssessment[];
}
export interface CapabilityRuntime {
  agent: AgentId;
  hostId: string;
  os: string;
  profile: string;
  probe: ProbeResult;
  adapterKind: 'real' | 'fake';
  compatibility: 'compatible' | 'incompatible' | 'unknown' | 'test-only';
  schemaHash: string;
  configurationFingerprint: string;
  pluginStatus: 'unverified' | 'verified';
  runtimeContext?: NativeRuntimeContext;
  evidenceIdentity?: CapabilityEvidenceIdentity;
}
export interface CapabilitySessionObservation {
  sessionId: string;
  nativeId: string | null;
  agent: AgentId;
  runtime: RuntimeIdentity;
  revision: string;
  account: { status: 'observed' | 'unavailable' | 'not-exposed'; value?: unknown };
  plugins: { status: 'observed' | 'unavailable' | 'not-exposed'; value?: unknown };
}
export interface CapabilitySnapshot {
  formatVersion: 1;
  revision: string;
  observedAt: string;
  workspaceId: string | null;
  runtimes: CapabilityRuntime[];
  capabilities: Capability[];
  inventory: NativeMethodInventoryEntry[];
  sessionObservation?: CapabilitySessionObservation;
  evidenceContext?: { sourceCommit: string | null; sourceFingerprint: string | null; databaseSchemaVersion: number };
  productCapabilities?: ProductCapability[];
}

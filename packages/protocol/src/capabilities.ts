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
}

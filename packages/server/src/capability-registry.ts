import { createHash } from 'node:crypto';
import { hostname, platform } from 'node:os';
import type { Capability, CapabilityEvidenceIdentity, CapabilityEvidenceRecord, CapabilityRuntime, CapabilitySnapshot, CapabilitySessionObservation, NativeMethodInventoryEntry, ProbeResult } from '@webdcc/protocol';
import nativeInventory from './native-inventory.json' with { type: 'json' };
import { dshRuntimeSummary, isSupportedDshVersion } from '@webdcc/adapter-dsh';
import type { SessionManager } from './manager.js';
import type { Store } from './store.js';
import { capabilityMethodImplementation, productCapabilities } from './capability-implementations.js';
import { assessCapabilityEvidence } from './capability-evidence.js';
import { buildManifest } from './build-info.js';
import evidenceManifest from '../../../docs/acceptance/vnext/capability-evidence.json' with { type: 'json' };
import { CURRENT_SCHEMA_VERSION } from './db.js';

const object = (value: unknown): Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const fingerprint = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function runtimeCompatibility(probe: ProbeResult, kind: CapabilityRuntime['adapterKind'], expected: string): CapabilityRuntime['compatibility'] {
  if (kind === 'fake') return 'test-only';
  if (!probe.installed || probe.version === undefined) return 'unknown';
  // Adapters review runtime compatibility; the inventory version pins the schema.
  if (probe.compatible !== undefined) return probe.compatible ? 'compatible' : 'incompatible';
  return probe.version === expected ? 'compatible' : 'incompatible';
}
const titles: Record<string, string> = {
  thread: '会话、历史与分叉', turn: '轮次、输入与停止', item: '工具、审批与问答', account: '账号与登录', model: '模型目录', mcpServer: 'MCP 服务与认证',
  session: '会话与历史', agent: 'Agent 控制', settings: '原生设置', configuration: '启动设置', interrupt: '停止当前轮次', setPermissionMode: '切换权限', setModel: '切换模型',
  'native-cli': '原生 CLI', 'native-web': '原生 Web',
};

/** Every native method remains inventoried even when this client has no UI for it. */
export const frozenNativeInventory = nativeInventory.entries as NativeMethodInventoryEntry[];

export class CapabilityRegistry {
  constructor(private readonly store: Store, private readonly manager: SessionManager,
    private readonly evidence: { records: readonly CapabilityEvidenceRecord[]; sourceCommit: string | null; sourceFingerprint: string | null } = {
      records: evidenceManifest.records as CapabilityEvidenceRecord[], sourceCommit: buildManifest?.commit ?? null, sourceFingerprint: buildManifest?.sourceFingerprint ?? null,
    }) {}

  async snapshot(workspaceId: string | null = null, sessionId?: string): Promise<CapabilitySnapshot> {
    if (sessionId !== undefined) {
      const session = this.manager.requireSession(sessionId);
      if (workspaceId !== null && workspaceId !== session.workspaceId) throw Object.assign(new Error('会话不属于所选工作区'), { statusCode: 400 });
      workspaceId = session.workspaceId;
    }
    if (workspaceId !== null && this.store.getWorkspace(workspaceId) === undefined) throw Object.assign(new Error('工作区不存在'), { statusCode: 404 });
    const runtimes: CapabilityRuntime[] = [];
    const capabilities: Capability[] = [];
    let inventory: NativeMethodInventoryEntry[] = [...frozenNativeInventory];
    const providers = this.store.listProviders().map(provider => ({
      id: provider.id, models: provider.models, details: provider.modelDetails,
      baseUrl: provider.baseUrl, endpoints: provider.endpoints, protocols: provider.protocols,
      codexCatalogPath: provider.codexCatalogPath, secretRef: provider.secretRef,
    }));
    for (const adapter of this.manager.adaptersList()) {
      const probe: ProbeResult = await adapter.probe().catch(() => ({ installed: false, pinnedVersion: nativeInventory.baseline[adapter.id], auth: 'unknown' as const, notes: ['原生探测失败'] }));
      const kind = adapter.kind ?? 'real';
      const expected = nativeInventory.baseline[adapter.id];
      const compatibility = runtimeCompatibility(probe, kind, expected);
      const source = nativeInventory.sources[adapter.id === 'claude-code' ? 'claude' : adapter.id];
      const context = probe.runtimeContext;
      const dshProtocol = adapter.id === 'dsh' && isSupportedDshVersion(probe.version) ? dshRuntimeSummary(probe.version) : undefined;
      const currentInventory: NativeMethodInventoryEntry[] = dshProtocol === undefined
        ? frozenNativeInventory.filter(entry => entry.agent === adapter.id)
        : [...dshProtocol.methods.map(method => ({ agent: 'dsh' as const, method, role: 'action' as const, capabilityId: `dsh.${method.split('/')[0]}` })),
          { agent: 'dsh', method: 'native-web-surface', role: 'action', capabilityId: 'dsh.native-web' }];
      if (dshProtocol !== undefined) inventory = [...inventory.filter(entry => entry.agent !== 'dsh'), ...currentInventory];
      runtimes.push({
        agent: adapter.id,
        hostId: context?.hostId ?? fingerprint({ hostname: hostname(), agent: adapter.id }).slice(0, 24),
        os: context === undefined ? platform() : context.os ?? 'unknown',
        profile: context === undefined ? 'native-default' : context.profile.identity ?? context.profile.scope,
        probe, adapterKind: kind, compatibility, schemaHash: context?.protocol?.schemaHash ?? dshProtocol?.schemaHash ?? source.sha256,
        configurationFingerprint: fingerprint({ providers, workspaceId, ...(context === undefined ? {} : { hostFingerprint: context.hostFingerprint, connectionRevision: context.connectionRevision }) }), pluginStatus: 'unverified',
        ...(context === undefined ? {} : { runtimeContext: context }),
      });
      const groups = new Map<string, NativeMethodInventoryEntry[]>();
      for (const entry of currentInventory.filter(entry => entry.role !== 'internal')) {
        const group = groups.get(entry.capabilityId) ?? [];
        group.push(entry);
        groups.set(entry.capabilityId, group);
      }
      for (const [id, entries] of groups) {
        const surface = id.endsWith('.native-cli') || id.endsWith('.native-web');
        const suffix = id.split('.').slice(1).join('.');
        const methodImplementations = entries.map(entry => capabilityMethodImplementation(adapter.id, entry.method));
        const implemented = methodImplementations.filter(method => method.structuredImplemented).length;
        const implementationStatus = implemented === entries.length ? 'complete' : implemented > 0 ? 'partial' : 'unmapped';
        const sourceSummary = `源码接入 ${implemented}/${entries.length} 个库存方法；原生行为与回退验证见独立证据，账号和插件状态以本次观察为准`;
        capabilities.push({ id, agent: adapter.id, title: titles[suffix] ?? `原生 ${suffix} 能力`, methods: entries.map(entry => entry.method),
          nativeAvailability: !probe.installed || probe.auth === 'missing' ? 'environment-blocked' : compatibility === 'compatible' ? 'available' : 'unknown',
          apiExposure: surface ? 'unsupported-in-api' : compatibility === 'compatible' ? dshProtocol?.experimental === true ? 'experimental' : 'public' : 'unverified',
          structuredImplemented: implementationStatus === 'complete', implementationStatus, methodImplementations,
          structuredVerified: false, fallbackVerified: false,
          reason: compatibility === 'incompatible' ? [`实际原生运行时未通过兼容检查（探测版本 ${probe.version}，协议基线 ${expected}）`, ...(probe.notes ?? [])].join('；') : surface ? '原生入口待实现与同会话验证' : sourceSummary, evidence: [],
        });
      }
    }
    inventory.sort((a, b) => `${a.agent}:${a.method}`.localeCompare(`${b.agent}:${b.method}`));
    let sessionObservation: CapabilitySessionObservation | undefined;
    if (sessionId !== undefined) {
      const native = await this.manager.nativeControls(sessionId, true);
      const catalog = object(native.catalog);
      const observed = (value: unknown, codex = false): CapabilitySessionObservation['account'] => {
        const record = object(value);
        if (value === undefined) return { status: 'not-exposed' };
        if (record['unavailable'] === true || codex && record['available'] !== true) return { status: 'unavailable' };
        return { status: 'observed', value: this.store.nativeEvents.redact(codex ? record['value'] : value) };
      };
      sessionObservation = { sessionId, nativeId: native.nativeId, agent: native.agent, runtime: native.runtime, revision: native.revision,
        account: observed(catalog['account'], native.agent === 'codex'), plugins: observed(catalog['plugins']) };
    }
    const databaseSchemaVersion = CURRENT_SCHEMA_VERSION;
    for (const capability of capabilities) {
      const runtime = runtimes.find(value => value.agent === capability.agent);
      if (runtime === undefined) continue;
      const selected = sessionObservation?.agent === capability.agent ? sessionObservation : undefined;
      const identity: CapabilityEvidenceIdentity = {
        sourceCommit: this.evidence.sourceCommit, sourceFingerprint: this.evidence.sourceFingerprint,
        nativeVersion: runtime.probe.version ?? null, schemaHash: runtime.schemaHash, databaseSchemaVersion,
        configurationFingerprint: fingerprint({ runtime: runtime.configurationFingerprint, installed: runtime.probe.installed, auth: runtime.probe.auth, compatibility: runtime.compatibility,
          ...(selected === undefined ? {} : { session: selected.revision }) }),
        target: { hostId: selected?.runtime.hostId ?? runtime.hostId, os: runtime.os,
          profile: runtime.runtimeContext?.profile.status === 'observed' ? runtime.profile : 'unknown',
          hostFingerprint: runtime.runtimeContext?.status === 'observed' ? runtime.runtimeContext.hostFingerprint ?? null : null,
          connectionRevision: selected === undefined ? runtime.runtimeContext?.connectionRevision ?? null : fingerprint(selected.runtime) },
      };
      runtime.evidenceIdentity = identity;
      const assessed = assessCapabilityEvidence(runtime.adapterKind === 'fake' ? [] : this.evidence.records, capability.id, capability.agent, capability.methods, identity);
      Object.assign(capability, assessed, { structuredVerified: capability.structuredImplemented && assessed.structuredVerified,
        evidence: assessed.evidenceAssessments.filter(record => record.applicability === 'current').map(record => record.reference) });
    }
    const content = { ...(sessionObservation === undefined ? {} : { sessionObservation }), formatVersion: 1 as const, workspaceId, runtimes, capabilities, inventory, productCapabilities,
      evidenceContext: { sourceCommit: this.evidence.sourceCommit, sourceFingerprint: this.evidence.sourceFingerprint, databaseSchemaVersion } };
    const snapshot = { ...content, revision: fingerprint(content), observedAt: new Date().toISOString() };
    this.store.saveCapabilitySnapshot(sessionId === undefined ? workspaceId ?? '*' : `session:${sessionId}`, snapshot.revision, snapshot);
    return snapshot;
  }

  async assertRevision(revision: string, workspaceId: string | null = null, sessionId?: string): Promise<CapabilitySnapshot> {
    const snapshot = await this.snapshot(workspaceId, sessionId);
    if (snapshot.revision !== revision) throw Object.assign(new Error('原生能力或配置已变化，请刷新后重试'), { statusCode: 409, code: 'capability-stale' });
    return snapshot;
  }
}

import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import type { ProviderDto, ProviderEndpointMap, DshSettingsView, DshSettingsPreview, DshProviderUpdate, DshDefaultModelUpdate, DshProviderSetup, DshModelInput } from '@webdcc/protocol';
import { api } from '../lib/api.js';
import { AGENT_IDS, agentText, isCompatible, sourceLabel, type AgentKey } from '../lib/agents.js';
import { refreshAppData, refreshDsh, refreshProviders, useAppData } from '../lib/appData.js';
import { DshProviderCredentials } from '../components/DshCredentials.js';
import { store } from '../lib/store.js';
import { randomUuid } from '../lib/uuid.js';
import { AgentMark } from '../components/AgentMark.js';
import { Icon } from '../components/Icon.js';

const UNIFIED_AGENTS: readonly Exclude<AgentKey, 'dsh'>[] = ['codex', 'claude-code', 'antigravity'];

const AGENT_PROTOCOL_META: Record<Exclude<AgentKey, 'dsh'>, { protocol: keyof ProviderEndpointMap; label: string; hint: string }> = {
  codex: { protocol: 'openai-responses', label: 'OpenAI Responses', hint: '支持可选 Codex 模型目录 JSON' },
  'claude-code': { protocol: 'anthropic-messages', label: 'Anthropic Messages', hint: '支持可选 Sonnet 模型 ID 映射' },
  antigravity: { protocol: 'gemini-api', label: 'Gemini API', hint: '需要填写 API Key' },
};

const DSH_PROTOCOLS: { id: DshProviderSetup['api']; label: string }[] = [
  { id: 'openai-completions', label: 'OpenAI Chat Completions' },
  { id: 'openai-responses', label: 'OpenAI Responses' },
  { id: 'anthropic-messages', label: 'Anthropic Messages' },
];

type FilterKey = 'all' | AgentKey;
type ModelDetail = { id: string; name: string; reasoningEfforts?: string[] };
type DshProviderView = DshSettingsView;
type ConfigGuide = Awaited<ReturnType<typeof api.configGuide>>;
const REASONING_OPTIONS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

function modelDetails(provider: ProviderDto): ModelDetail[] {
  return provider.models.map((id) => provider.modelDetails?.find((model) => model.id === id) ?? { id, name: id });
}

function providerProtocol(agent: Exclude<AgentKey, 'dsh'>): keyof ProviderEndpointMap {
  return AGENT_PROTOCOL_META[agent].protocol;
}

function endpointFor(provider: ProviderDto, agent: Exclude<AgentKey, 'dsh'>): string {
  return provider.endpoints?.[providerProtocol(agent)] ?? provider.baseUrl;
}

function adaptedAgents(provider: ProviderDto): Exclude<AgentKey, 'dsh'>[] {
  return UNIFIED_AGENTS.filter(agent => isCompatible(agent, provider));
}

function agentStatus(agent: AgentKey, meta: ReturnType<typeof useAppData>['meta'], dsh: ReturnType<typeof useAppData>['dsh'], providers: ProviderDto[]): { label: string; count: number; enabled: boolean } {
  const info = meta?.agents[agent];
  const installed = info !== undefined && info.installed !== false;
  if (agent === 'dsh') return { label: installed && dsh?.connected === true ? '已连接' : '未连接', count: dsh?.connected === true ? 1 : 0, enabled: installed && dsh?.connected === true };
  const count = providers.filter((provider) => isCompatible(agent, provider)).length;
  return { label: installed ? '可用' : '不可用', count, enabled: installed };
}

/** 统一 Provider 管理中心：一套配置适配多 Agent，不同 Agent 的专属字段按需自动适配，并内置 Agent 自配置 Skill 指南。 */
export function ProvidersPage({ initialHarness }: { initialHarness?: AgentKey }): React.ReactElement {
  const { meta, providers, dsh } = useAppData();
  const [filter, setFilter] = useState<FilterKey>(initialHarness ?? 'all');
  const [dshLink, setDshLink] = useState('');
  const [dshError, setDshError] = useState<string | null>(null);
  const [dshProvider, setDshProvider] = useState<DshProviderView | null>(null);
  const [selectedDshProvider, setSelectedDshProvider] = useState<string | undefined>();
  const [scanInfo, setScanInfo] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
  const [showGuide, setShowGuide] = useState(false);
  const [guide, setGuide] = useState<ConfigGuide | null>(null);
  const [guideError, setGuideError] = useState<string | null>(null);
  const [scanRunning, setScanRunning] = useState(false);
  const [dshLoading, setDshLoading] = useState(false);
  const [dshLoadError, setDshLoadError] = useState<string | null>(null);
  const [dshReload, setDshReload] = useState(0);
  const scanLock = useRef(false);
  const scanRequest = useRef(0);
  const dshRequest = useRef(0);
  const mounted = useRef(false);

  const scanProviders = async (restore = false): Promise<void> => {
    if (scanLock.current) return;
    scanLock.current = true; const request = ++scanRequest.current; setScanRunning(true); setScanInfo(null);
    try {
      const result = restore ? await api.providerRestore() : await api.providerScan();
      if (!mounted.current || request !== scanRequest.current) return;
      setScanInfo(restore ? '已恢复 ' + result.imported + ' 个 Provider' : '扫描完成，新增 ' + result.imported + ' 个 Provider');
      await refreshProviders();
    } catch (cause) { if (mounted.current && request === scanRequest.current) setScanInfo(cause instanceof Error ? cause.message : String(cause)); }
    finally { if (request === scanRequest.current) { scanLock.current = false; if (mounted.current) setScanRunning(false); } }
  };

  useEffect(() => {
    mounted.current = true;
    void scanProviders();
    void refreshDsh();
    return () => { mounted.current = false; dshRequest.current += 1; scanRequest.current += 1; scanLock.current = false; };
  }, []);

  useEffect(() => {
    if (filter === 'dsh') void refreshDsh();
  }, [filter]);

  useEffect(() => {
    if (!showGuide || guide !== null) return;
    setGuideError(null);
    void api.configGuide().then(result => {
      if (mounted.current) setGuide(result);
    }).catch((cause: unknown) => {
      if (mounted.current) setGuideError(cause instanceof Error ? cause.message : String(cause));
    });
  }, [showGuide, guide]);

  const reload = (): void => {
    void refreshProviders();
    void refreshDsh();
    void refreshAppData();
    setDshReload(value => value + 1);
  };

  useEffect(() => {
    const request = ++dshRequest.current;
    if (dsh?.connected !== true) { setDshProvider(null); setDshLoading(false); setDshLoadError(null); return; }
    setDshProvider(previous => selectedDshProvider === undefined || previous?.providerKey === selectedDshProvider ? previous : null);
    setDshLoading(true); setDshLoadError(null);
    void api.dshProvider(selectedDshProvider).then(view => {
      if (mounted.current && request === dshRequest.current) setDshProvider(view);
    }).catch((cause: unknown) => {
      if (mounted.current && request === dshRequest.current) setDshLoadError(cause instanceof Error ? cause.message : String(cause));
    }).finally(() => { if (mounted.current && request === dshRequest.current) setDshLoading(false); });
  }, [dsh?.connected, selectedDshProvider, dshReload]);

  const filteredProviders = useMemo(
    () => filter === 'all' ? providers : filter === 'dsh' ? [] : providers.filter((provider) => isCompatible(filter, provider)),
    [filter, providers],
  );

  const showUnifiedSection = filter !== 'dsh';
  const showDshSection = filter === 'all' || filter === 'dsh';

  return (
    <main className="main" data-testid="providers-page">
      <div className="mobile-only session-header" style={{ borderBottom: 0 }}>
        <div className="session-header-row">
          <button type="button" className="icon-btn drawer-toggle" aria-label="会话列表" onClick={() => store.setDrawer(true)}>
            <Icon name="menu" size={18} />
          </button>
        </div>
      </div>
      <div className="settings">
        <div className="settings-inner providers-settings">
          <header className="unified-provider-header">
            <div>
              <h1>统一 Provider 管理</h1>
              <p className="lead">一个 Provider 可同时适配多个 Agent，各家协议与专属参数按需自动适配，并支持 Agent 通过内置 Skill 自主配置。</p>
              {meta !== null ? <p className="muted" style={{ fontSize: 12, marginTop: 4 }}>版本 {meta.version} · commit {meta.commit.slice(0, 8)} · 构建于 {meta.builtAt}</p> : null}
            </div>
            <div className="row-actions unified-provider-toolbar">
              <button type="button" className="btn small ghost" data-testid="provider-scan" disabled={scanRunning} onClick={() => void scanProviders()}>
                <Icon name="refresh" size={14} /> 扫描本机
              </button>
              <button type="button" className="btn small ghost" data-testid="provider-restore" disabled={scanRunning} onClick={() => void scanProviders(true)}>
                恢复已忽略
              </button>
              <button type="button" className={'btn small ' + (showGuide ? '' : 'ghost')} data-testid="provider-config-guide-toggle" onClick={() => setShowGuide(value => !value)}>
                <Icon name="sparkle" size={14} /> Agent 自配置 Skill
              </button>
              <Link to="/settings/diagnostics" className="btn small ghost">
                <Icon name="tool" size={14} /> 诊断
              </Link>
              {showUnifiedSection ? (
                <button type="button" className="btn small primary" onClick={() => setShowCreate(value => !value)}>
                  {showCreate ? '收起表单' : '新增 Provider'}
                </button>
              ) : null}
            </div>
          </header>

          {scanRunning ? <p className="muted" role="status">正在扫描本机 Provider 配置…</p> : null}
          {scanInfo !== null ? <p className="muted" role="status" style={{ fontSize: 12 }}>{scanInfo}</p> : null}

          <nav className="provider-filter-bar" role="tablist" aria-label="按 Agent 筛选 Provider">
            <button
              type="button"
              role="tab"
              aria-selected={filter === 'all'}
              className={'provider-filter-pill ' + (filter === 'all' ? 'active' : '')}
              onClick={() => setFilter('all')}
            >
              <strong>全部统一视图</strong>
              <span className="badge">{providers.length + (dsh?.connected ? 1 : 0)}</span>
            </button>
            {AGENT_IDS.map((id) => {
              const status = agentStatus(id, meta, dsh, providers);
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={filter === id}
                  className={'provider-filter-pill ' + (filter === id ? 'active' : '')}
                  onClick={() => setFilter(id)}
                >
                  <AgentMark agent={id} size="sm" strong={filter === id} />
                  <strong>{agentText(id).name}</strong>
                  <span className={'badge ' + (status.enabled ? '' : 'off')}>
                    {id === 'dsh' ? status.label : `${status.count}`}
                  </span>
                </button>
              );
            })}
          </nav>

          {showGuide ? <ConfigGuidePanel guide={guide} error={guideError} onClose={() => setShowGuide(false)} /> : null}

          {showUnifiedSection ? (
            <section
              className="panel provider-tree-panel"
              aria-label={filter === 'all' ? '统一 Provider 列表' : `${agentText(filter).name} Provider`}
              data-testid={filter === 'all' ? 'unified-providers-panel' : 'harness-provider-' + filter}
            >
              {showCreate ? (
                <UnifiedCreateProviderForm
                  key={filter}
                  initialAgent={filter === 'all' ? undefined : filter}
                  dshView={dshProvider}
                  onSaved={() => { setShowCreate(false); reload(); }}
                  onCancel={() => setShowCreate(false)}
                />
              ) : null}

              <div className="provider-tree-list">
                {filteredProviders.length === 0 ? (
                  <div className="empty-state provider-empty">
                    <strong>{filter === 'all' ? '还没有统一 Provider' : `还没有适配 ${agentText(filter).name} 的 Provider`}</strong>
                    <span>点击「新增 Provider」填写一次连接与密钥，按需勾选适配 Codex / Claude Code / Antigravity / DSH，或点击「扫描本机」自动导入。</span>
                  </div>
                ) : (
                  filteredProviders.map((provider) => (
                    <UnifiedProviderCard
                      key={provider.id}
                      provider={provider}
                      focusAgent={filter === 'all' ? undefined : filter}
                      onSaved={reload}
                    />
                  ))
                )}
              </div>
            </section>
          ) : null}

          {showDshSection ? (
            <div className="dsh-unified-section">
              {dshLoading ? <p className="muted" role="status">正在读取 DeepSeek Harness Provider…</p> : null}
              {dshLoadError !== null ? (
                <div className="error-card" role="alert">
                  {dshLoadError}
                  <button type="button" className="btn small" onClick={reload}>重试</button>
                </div>
              ) : null}
              <DshHarnessCard
                key={`${dshProvider?.target.id ?? 'none'}:${dshProvider?.providerKey ?? 'none'}`}
                dsh={dsh}
                dshLink={dshLink}
                setDshLink={setDshLink}
                dshError={dshError}
                setDshError={setDshError}
                provider={dshProvider}
                onReload={reload}
                onSelectProvider={setSelectedDshProvider}
              />
            </div>
          ) : null}
        </div>
      </div>
    </main>
  );
}

function ConfigGuidePanel({ guide, error, onClose }: { guide: ConfigGuide | null; error: string | null; onClose: () => void }): React.ReactElement {
  const [copied, setCopied] = useState<'skill' | 'prompt' | null>(null);
  const copyText = async (kind: 'skill' | 'prompt', text: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(kind);
      setTimeout(() => setCopied(current => current === kind ? null : current), 2000);
    } catch {
      // Ignore clipboard failure in headless/restricted contexts.
    }
  };
  const agentPrompt = '请先阅读 webdcc-config Skill 或调用 GET /api/config/guide，了解本机 WebDCC 的配置加载路径与统一 Provider API，然后帮我配置或检查所有 Agent 的 Provider。';
  return (
    <section className="panel config-guide-panel" data-testid="config-guide-panel">
      <div className="panel-head">
        <div>
          <h2>Agent 自配置与 Skill 指南（<code>webdcc-config</code>）</h2>
          <small className="panel-subtitle">Codex、Claude Code、Antigravity 与 DSH 均已接入内置 <code>webdcc-config</code> Skill；可直接发起配置会话或让 Agent 调用 <code>GET /api/config/guide</code>。</small>
        </div>
        <div className="row-actions">
          <Link to="/new" search={{ prompt: agentPrompt }} className="btn primary small">
            让 AI 帮我配置
          </Link>
          {guide !== null ? (
            <>
              <button type="button" className="btn small" onClick={() => void copyText('prompt', agentPrompt)}>
                {copied === 'prompt' ? '已复制指令' : '复制给 Agent 的指令'}
              </button>
              <button type="button" className="btn small ghost" onClick={() => void copyText('skill', guide.skillMarkdown)}>
                {copied === 'skill' ? '已复制 Skill' : '复制 Skill 全文'}
              </button>
            </>
          ) : null}
          <button type="button" className="icon-btn" aria-label="关闭指南" onClick={onClose}>
            <Icon name="x" size={16} />
          </button>
        </div>
      </div>
      {error !== null ? <div className="error-card" role="alert">{error}</div> : null}
      {guide === null && error === null ? <p className="muted" role="status">正在加载配置指南…</p> : null}
      {guide !== null ? (
        <div className="config-guide-body">
          <div className="config-guide-grid">
            <div className="config-guide-card">
              <h3>配置加载目录（<code>{guide.dataDir}</code>）</h3>
              <ul className="config-guide-list">
                {guide.configFiles.map(file => (
                  <li key={file.path}>
                    <strong>{file.role}</strong>
                    <code>{file.path}</code>
                  </li>
                ))}
              </ul>
            </div>
            <div className="config-guide-card">
              <h3>各 Agent 适配规则</h3>
              <ul className="config-guide-list">
                {guide.agentAdaptations.map(item => (
                  <li key={item.agent}>
                    <strong>{agentText(item.agent).name}</strong>
                    <span>协议 <code>{item.protocol}</code> · 原生 <code>{item.nativeConfig}</code></span>
                    <small className="muted">专属字段：{item.extraFields.join(', ')}</small>
                    {item.skillDelivery !== undefined ? <small className="muted">Skill 接入：{item.skillDelivery}</small> : null}
                  </li>
                ))}
              </ul>
            </div>
          </div>
          <div className="config-guide-card">
            <h3>Agent 自配置 REST API</h3>
            <ul className="config-guide-endpoints">
              {guide.apiEndpoints.map(ep => (
                <li key={`${ep.method}:${ep.path}`}>
                  <span className="badge">{ep.method}</span>
                  <code>{ep.path}</code>
                  <span className="muted">{ep.description}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}
    </section>
  );
}

const dshModelInput = (images: boolean): DshModelInput[] => images ? ['text', 'image'] : ['text'];

function DshModelInputField({ images, disabled, onChange }: { images: boolean; disabled: boolean; onChange: (images: boolean) => void }): React.ReactElement {
  return (
    <label className="field">
      <span>输入类型</span>
      <select aria-label="输入类型" className="text-input" value={images ? 'text-image' : 'text'} disabled={disabled} onChange={event => onChange(event.target.value === 'text-image')}>
        <option value="text">文字</option>
        <option value="text-image">文字和图片</option>
      </select>
    </label>
  );
}

function SonnetModelField({ value, disabled, onChange }: { value: string; disabled?: boolean; onChange: (value: string) => void }): React.ReactElement {
  return (
    <label className="field">
      <span>Sonnet 模型 ID（可选）</span>
      <input className="text-input" value={value} disabled={disabled} maxLength={256} placeholder="例如 claude-sonnet-4-6" onChange={event => onChange(event.target.value)} />
      <small className="muted">原生选择 Sonnet 时使用此 ID，留空沿用原生配置。</small>
    </label>
  );
}

function validateUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return ['http:', 'https:'].includes(parsed.protocol);
  } catch {
    return false;
  }
}

function UnifiedCreateProviderForm({ initialAgent, dshView, onSaved, onCancel }: {
  initialAgent?: Exclude<AgentKey, 'dsh'>;
  dshView: DshSettingsView | null;
  onSaved: () => void;
  onCancel: () => void;
}): React.ReactElement {
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [modelsText, setModelsText] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [enabledAgents, setEnabledAgents] = useState<Exclude<AgentKey, 'dsh'>[]>(() => initialAgent ? [initialAgent] : ['codex', 'claude-code']);
  const [syncDsh, setSyncDsh] = useState(false);
  const [dshProtocol, setDshProtocol] = useState<DshProviderSetup['api']>('openai-completions');
  const [endpoints, setEndpoints] = useState<Partial<Record<keyof ProviderEndpointMap, string>>>({});
  const [codexCatalogPath, setCodexCatalogPath] = useState('');
  const [claudeSonnetModel, setClaudeSonnetModel] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitLock = useRef(false);

  const toggleAgent = (agent: Exclude<AgentKey, 'dsh'>): void => {
    setEnabledAgents(current => current.includes(agent) ? current.filter(item => item !== agent) : [...current, agent]);
    setError(null);
  };

  const models = modelsText.split(',').map(value => value.trim()).filter(Boolean);
  const protocols = enabledAgents.map(agent => providerProtocol(agent));

  const submit = async (): Promise<void> => {
    if (submitLock.current || saving) return;
    const trimmedName = name.trim();
    const trimmedBaseUrl = baseUrl.trim();
    if (trimmedName === '') { setError('请填写 Provider 名称。'); return; }
    if (trimmedBaseUrl === '' || !validateUrl(trimmedBaseUrl)) { setError('默认 Base URL 必须是有效的 http:// 或 https:// 地址。'); return; }
    if (protocols.length === 0 && !syncDsh) { setError('请至少选择一个适配的 Agent。'); return; }
    if (protocols.includes('gemini-api') && apiKey.trim() === '') { setError('适配 Antigravity（Gemini API）时必须填写 API Key。'); return; }
    if (syncDsh && models.length === 0) { setError('同步创建到 DeepSeek Harness 时请至少填写一个模型 ID。'); return; }

    const customEndpoints: Record<string, string> = {};
    for (const agent of enabledAgents) {
      const protocol = providerProtocol(agent);
      const override = endpoints[protocol]?.trim() ?? '';
      if (override !== '') {
        if (!validateUrl(override)) { setError(`${agentText(agent).name} 的自定义端点不是有效的 http:// 或 https:// 地址。`); return; }
        customEndpoints[protocol] = override;
      }
    }

    submitLock.current = true;
    setSaving(true);
    setError(null);
    try {
      if (protocols.length > 0) {
        await api.createProvider({
          name: trimmedName,
          baseUrl: trimmedBaseUrl,
          protocols,
          ...(Object.keys(customEndpoints).length === 0 ? {} : { endpoints: customEndpoints }),
          models,
          ...(models.length === 0 ? {} : { modelDetails: models.map(id => ({ id, name: id })) }),
          ...(apiKey.trim() === '' ? {} : { apiKey }),
          ...(enabledAgents.includes('codex') && codexCatalogPath.trim() !== '' ? { codexCatalogPath: codexCatalogPath.trim() } : {}),
          ...(enabledAgents.includes('claude-code') && claudeSonnetModel.trim() !== '' ? { claudeSonnetModel: claudeSonnetModel.trim() } : {}),
        });
      }
      if (syncDsh && dshView?.writable) {
        const result = await api.setupDshProvider({
          targetId: dshView.target.id,
          expectedRevision: dshView.providerRevision,
          requestId: randomUuid(),
          name: trimmedName,
          baseURL: trimmedBaseUrl,
          api: dshProtocol,
          models,
          ...(apiKey.trim() === '' ? {} : { apiKey }),
        });
        if (result.credential === 'unconfirmed') {
          setError('统一 Provider 已创建，但 DSH 未确认密钥保存，请在下方 DSH 卡片中核对凭据。');
          return;
        }
      }
      onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      submitLock.current = false;
      setSaving(false);
    }
  };

  return (
    <form className="provider-create-form unified-create-form" data-testid="provider-create-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <div className="unified-form-section">
        <h3>1. 通用连接信息</h3>
        <div className="form-grid">
          <label className="field">
            <span>Provider 名称</span>
            <input className="text-input" data-testid="provider-name" value={name} disabled={saving} onChange={event => { setName(event.target.value); setError(null); }} placeholder="例如 OpenRouter / 公司网关" />
          </label>
          <label className="field">
            <span>Base URL</span>
            <input className="text-input" data-testid="provider-baseurl" type="text" inputMode="url" value={baseUrl} disabled={saving} onChange={event => { setBaseUrl(event.target.value); setError(null); }} placeholder="https://api.example.com/v1" />
          </label>
          <label className="field">
            <span>API Key</span>
            <input className="text-input" data-testid="provider-key" type="password" autoComplete="new-password" value={apiKey} disabled={saving} onChange={event => { setApiKey(event.target.value); setError(null); }} placeholder="sk-..." />
          </label>
          <label className="field">
            <span>模型 ID</span>
            <input className="text-input" data-testid="provider-models" value={modelsText} disabled={saving} onChange={event => { setModelsText(event.target.value); setError(null); }} placeholder="多个模型 ID 用逗号分隔" />
          </label>
        </div>
      </div>

      <div className="unified-form-section">
        <h3>2. Agent 适配配置（按需勾选，每家独立覆盖端点与专属参数）</h3>
        <div className="agent-adapt-grid">
          {UNIFIED_AGENTS.map(agent => {
            const active = enabledAgents.includes(agent);
            const meta = AGENT_PROTOCOL_META[agent];
            return (
              <div key={agent} className={'agent-adapt-card ' + (active ? 'active' : '')}>
                <div className="agent-adapt-head">
                  <label className="agent-adapt-toggle">
                    <input type="checkbox" checked={active} disabled={saving} onChange={() => toggleAgent(agent)} />
                    <AgentMark agent={agent} size="sm" strong={active} />
                    <strong>{agentText(agent).name}</strong>
                  </label>
                  <span className="protocol-chip">{meta.label}</span>
                </div>
                {active ? (
                  <div className="agent-adapt-fields">
                    <label className="field">
                      <span>独立端点覆盖（留空沿用默认 Base URL）</span>
                      <input
                        className="text-input"
                        type="text"
                        inputMode="url"
                        value={endpoints[meta.protocol] ?? ''}
                        disabled={saving}
                        placeholder={baseUrl || 'https://...'}
                        onChange={event => setEndpoints(current => ({ ...current, [meta.protocol]: event.target.value }))}
                      />
                    </label>
                    {agent === 'codex' ? (
                      <label className="field">
                        <span>Codex 模型目录路径（可选）</span>
                        <input className="text-input" value={codexCatalogPath} disabled={saving} placeholder="/path/to/model_catalog.json" onChange={event => setCodexCatalogPath(event.target.value)} />
                      </label>
                    ) : null}
                    {agent === 'claude-code' ? (
                      <SonnetModelField value={claudeSonnetModel} disabled={saving} onChange={setClaudeSonnetModel} />
                    ) : null}
                    {agent === 'antigravity' ? (
                      <small className="muted">通过 <code>GEMINI_API_KEY</code> 与 <code>GOOGLE_GEMINI_BASE_URL</code> 注入官方 Antigravity ACP。</small>
                    ) : null}
                  </div>
                ) : (
                  <small className="muted">{meta.hint}</small>
                )}
              </div>
            );
          })}

          {dshView?.writable ? (
            <div className={'agent-adapt-card ' + (syncDsh ? 'active' : '')}>
              <label className="agent-adapt-toggle">
                <input type="checkbox" checked={syncDsh} disabled={saving} onChange={() => { setSyncDsh(value => !value); setError(null); }} />
                <AgentMark agent="dsh" size="sm" strong={syncDsh} />
                <span>
                  <strong>DeepSeek Harness</strong>
                  <small>同步创建 DSH 第三方 Provider</small>
                </span>
              </label>
              {syncDsh ? (
                <div className="agent-adapt-fields">
                  <label className="field">
                    <span>DSH 接口协议</span>
                    <select className="text-input" value={dshProtocol} disabled={saving} onChange={event => setDshProtocol(event.target.value as DshProviderSetup['api'])}>
                      {DSH_PROTOCOLS.map(item => <option key={item.id} value={item.id}>{item.label}</option>)}
                    </select>
                  </label>
                  <small className="muted">会同步写入已连接的 DSH Host（需要填写至少一个模型 ID）。</small>
                </div>
              ) : (
                <small className="muted">支持同步注册到已连接的 DSH Host</small>
              )}
            </div>
          ) : null}
        </div>
      </div>

      <div className="row-actions provider-create-actions">
        <button type="submit" className="btn primary" data-testid="provider-create" disabled={saving}>
          {saving ? '保存中…' : '创建 Provider'}
        </button>
        <button type="button" className="btn ghost" disabled={saving} onClick={onCancel}>取消</button>
      </div>
      {error !== null ? <div className="error-card" role="alert">{error}</div> : null}
    </form>
  );
}

function UnifiedProviderCard({ provider, focusAgent, onSaved }: {
  provider: ProviderDto;
  focusAgent?: Exclude<AgentKey, 'dsh'>;
  onSaved: () => void;
}): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [editProvider, setEditProvider] = useState(false);
  const [modelDraft, setModelDraft] = useState<ModelDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const operationLock = useRef(false);
  const models = modelDetails(provider);
  const agents = adaptedAgents(provider);
  const primaryUrl = focusAgent ? endpointFor(provider, focusAgent) : provider.baseUrl;

  const saveProvider = (patch: Record<string, unknown>): void => {
    if (operationLock.current) return;
    if (Object.keys(patch).length === 0) { setEditProvider(false); return; }
    operationLock.current = true;
    setSaving(true); setError(null);
    void api.updateProvider(provider.id, patch)
      .then(() => { setEditProvider(false); onSaved(); })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => { operationLock.current = false; setSaving(false); });
  };

  const saveModels = (next: ModelDetail[]): void => {
    if (operationLock.current) return;
    operationLock.current = true;
    setSaving(true); setError(null);
    void api.updateProvider(provider.id, { models: next.map((model) => model.id), modelDetails: next })
      .then(() => { setModelDraft(null); onSaved(); })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => { operationLock.current = false; setSaving(false); });
  };

  const saveModel = (draft: ModelDetail): void => {
    const id = draft.id.trim(); const name = draft.name.trim() || id;
    if (id === '') return;
    const duplicate = models.some((model) => model.id === id && (modelDraft === null || model.id !== modelDraft.id));
    if (duplicate) { setError('模型 ID 已存在：' + id); return; }
    const next = modelDraft !== null && models.some((model) => model.id === modelDraft.id)
      ? models.map((model) => model.id === modelDraft.id ? { ...draft, id, name } : model)
      : [...models, { ...draft, id, name }];
    saveModels(next);
  };

  const removeModel = (id: string): void => saveModels(models.filter((model) => model.id !== id));

  const localChange = (action: 'update' | 'ignore'): void => {
    if (operationLock.current) return;
    if (action === 'update' && !window.confirm('更新此 Provider 的本机地址和 Key？已有会话下次启动会使用更新后的配置；名称和自定义模型设置会保留。')) return;
    operationLock.current = true;
    setSaving(true); setError(null);
    void api.providerLocalChange(provider.id, action)
      .then(onSaved)
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => { operationLock.current = false; setSaving(false); });
  };

  const removeProvider = (): void => {
    if (operationLock.current || !window.confirm('删除 Provider“' + provider.name + '”？已有会话使用的 Provider 无法删除。')) return;
    operationLock.current = true;
    setSaving(true); setError(null);
    void api.deleteProvider(provider.id)
      .then(onSaved)
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause)))
      .finally(() => { operationLock.current = false; setSaving(false); });
  };

  return (
    <article className={'provider-tree ' + (open ? 'open' : '')} data-testid={'provider-' + provider.id}>
      <button type="button" className="provider-tree-head" onClick={() => setOpen((value) => !value)} aria-expanded={open}>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} size={15} />
        <span className="provider-tree-title">
          <strong>{provider.name}</strong>
          <small>{primaryUrl}</small>
        </span>
        <span className="provider-agent-chips">
          {agents.map(agent => (
            <span key={agent} className="provider-agent-chip" title={`已适配 ${agentText(agent).name}`}>
              <AgentMark agent={agent} size="sm" />
              <span>{agent === 'claude-code' ? 'Claude' : agentText(agent).name}</span>
            </span>
          ))}
        </span>
        <span className="provider-tree-meta">
          {provider.localChange?.status === 'changed' ? <span className="badge warn">本机已变化</span> : null}
          <span className="badge">{models.length} 模型</span>
          <span className={'badge ' + (provider.hasKey ? '' : 'warn')}>
            {provider.hasKey ? 'Key ····' + (provider.keyHint ?? '') : '缺少 Key'}
          </span>
        </span>
      </button>

      {open ? (
        <div className="provider-tree-body">
          <div className="provider-facts">
            <span>{sourceLabel(provider.source)}</span>
            {provider.note !== undefined ? <span className="provider-note">{provider.note}</span> : null}
            <span className="provider-facts-actions">
              <button type="button" className="btn small ghost" onClick={() => setEditProvider((value) => !value)}>
                {editProvider ? '收起编辑' : '编辑连接与适配'}
              </button>
              <button type="button" className="btn small ghost danger-text" onClick={removeProvider}>删除</button>
            </span>
          </div>

          {provider.localChange !== undefined ? (
            <div className="notice-card" data-testid="provider-local-change">
              <span>{provider.localChange.status === 'ignored' ? '已忽略本次本机配置变化' : '本机配置已变化'}。已有会话仍保留此 Provider；新会话默认使用当前本机配置，已保存选择优先。</span>
              <div className="row-actions">
                <button type="button" className="btn small" disabled={saving} onClick={() => localChange('update')}>更新</button>
                {provider.localChange.status === 'ignored' ? null : <button type="button" className="btn small ghost" disabled={saving} onClick={() => localChange('ignore')}>忽略</button>}
              </div>
            </div>
          ) : null}

          {!editProvider ? (
            <div className="provider-adapt-summary">
              {agents.map(agent => {
                const url = endpointFor(provider, agent);
                const extra = agent === 'claude-code' && provider.claudeSonnetModel
                  ? `Sonnet 映射：${provider.claudeSonnetModel}`
                  : agent === 'codex' && provider.codexCatalogPath
                    ? `目录：${provider.codexCatalogPath}`
                    : AGENT_PROTOCOL_META[agent].label;
                return (
                  <div key={agent} className="provider-adapt-summary-item">
                    <div className="provider-adapt-summary-head">
                      <AgentMark agent={agent} size="sm" strong />
                      <strong>{agentText(agent).name}</strong>
                      <span className="protocol-chip">{AGENT_PROTOCOL_META[agent].protocol}</span>
                    </div>
                    <code>{url}</code>
                    <small className="muted">{extra}</small>
                  </div>
                );
              })}
            </div>
          ) : (
            <UnifiedProviderEditForm provider={provider} saving={saving} onSave={saveProvider} onCancel={() => setEditProvider(false)} />
          )}

          <div className="model-tree">
            <div className="model-tree-head">
              <div>
                <strong>模型列表</strong>
                <small>同一 Provider 下的模型可供已适配的 Agent 共享选择</small>
              </div>
              <button type="button" className="btn small" onClick={() => { setError(null); setModelDraft({ id: '', name: '' }); }}>
                添加 Model
              </button>
            </div>
            <div className="model-list">
              {models.length === 0 && modelDraft === null ? (
                <div className="model-empty">这个 Provider 还没有模型。点击「添加 Model」。</div>
              ) : null}
              {models.map((model) => (
                <ModelRow
                  key={model.id}
                  model={model}
                  onEdit={() => { setError(null); setModelDraft(model); }}
                  onDelete={() => removeModel(model.id)}
                />
              ))}
              {modelDraft !== null ? (
                <ModelForm draft={modelDraft} saving={saving} onChange={setModelDraft} onCancel={() => setModelDraft(null)} onSave={saveModel} />
              ) : null}
            </div>
            {error !== null ? <div className="error-card" role="alert">{error}</div> : null}
          </div>
        </div>
      ) : null}
    </article>
  );
}

function UnifiedProviderEditForm({ provider, saving, onSave, onCancel }: {
  provider: ProviderDto;
  saving: boolean;
  onSave: (patch: Record<string, unknown>) => void;
  onCancel: () => void;
}): React.ReactElement {
  const [name, setName] = useState(provider.name);
  const [baseUrl, setBaseUrl] = useState(provider.baseUrl);
  const [apiKey, setApiKey] = useState('');
  const [enabledAgents, setEnabledAgents] = useState<Exclude<AgentKey, 'dsh'>[]>(() => adaptedAgents(provider));
  const [endpoints, setEndpoints] = useState<Partial<Record<keyof ProviderEndpointMap, string>>>(() => ({ ...(provider.endpoints ?? {}) }));
  const [codexCatalogPath, setCodexCatalogPath] = useState(provider.codexCatalogPath ?? '');
  const [claudeSonnetModel, setClaudeSonnetModel] = useState(provider.claudeSonnetModel ?? '');
  const [error, setError] = useState<string | null>(null);

  const toggleAgent = (agent: Exclude<AgentKey, 'dsh'>): void => {
    setEnabledAgents(current => current.includes(agent) ? current.filter(item => item !== agent) : [...current, agent]);
    setError(null);
  };

  const submit = (): void => {
    const trimmedName = name.trim();
    const trimmedBaseUrl = baseUrl.trim();
    if (trimmedName === '') { setError('请填写 Provider 名称。'); return; }
    if (trimmedBaseUrl === '' || !validateUrl(trimmedBaseUrl)) { setError('默认 Base URL 必须是有效的 http:// 或 https:// 地址。'); return; }
    if (enabledAgents.length === 0) { setError('请至少选择一个适配的 Agent。'); return; }
    const protocols = enabledAgents.map(agent => providerProtocol(agent));
    if (protocols.includes('gemini-api') && !provider.hasKey && apiKey.trim() === '') {
      setError('适配 Antigravity（Gemini API）时必须填写 API Key。');
      return;
    }
    const nextEndpoints: Record<string, string> = {};
    for (const agent of enabledAgents) {
      const protocol = providerProtocol(agent);
      const override = endpoints[protocol]?.trim() ?? '';
      if (override !== '' && override !== trimmedBaseUrl) {
        if (!validateUrl(override)) { setError(`${agentText(agent).name} 的端点地址无效。`); return; }
        nextEndpoints[protocol] = override;
      }
    }
    setError(null);
    onSave({
      name: trimmedName,
      baseUrl: trimmedBaseUrl,
      protocols,
      endpoints: nextEndpoints,
      ...(apiKey === '' ? {} : { apiKey }),
      ...(enabledAgents.includes('codex') ? { codexCatalogPath: codexCatalogPath.trim() } : {}),
      ...(enabledAgents.includes('claude-code') ? { claudeSonnetModel: claudeSonnetModel.trim() || null } : { claudeSonnetModel: null }),
    });
  };

  return (
    <form className="provider-edit-form" onSubmit={event => { event.preventDefault(); if (!saving) submit(); }}>
      <div className="form-grid">
        <label className="field">
          <span>Provider 名称</span>
          <input className="text-input" value={name} disabled={saving} onChange={event => setName(event.target.value)} required />
        </label>
        <label className="field">
          <span>默认 Base URL</span>
          <input className="text-input" type="text" inputMode="url" value={baseUrl} disabled={saving} onChange={event => setBaseUrl(event.target.value)} required />
        </label>
        <label className="field">
          <span>替换 API Key（留空不修改）</span>
          <input className="text-input" type="password" value={apiKey} disabled={saving} placeholder={provider.hasKey ? '已配置' : '未配置'} onChange={event => setApiKey(event.target.value)} />
        </label>
      </div>

      <div className="agent-adapt-grid" style={{ marginTop: 12 }}>
        {UNIFIED_AGENTS.map(agent => {
          const active = enabledAgents.includes(agent);
          const meta = AGENT_PROTOCOL_META[agent];
          return (
            <div key={agent} className={'agent-adapt-card ' + (active ? 'active' : '')}>
              <label className="agent-adapt-toggle">
                <input type="checkbox" checked={active} disabled={saving} onChange={() => toggleAgent(agent)} />
                <AgentMark agent={agent} size="sm" strong={active} />
                <span>
                  <strong>{agentText(agent).name}</strong>
                  <small>{meta.label}</small>
                </span>
              </label>
              {active ? (
                <div className="agent-adapt-fields">
                  <label className="field">
                    <span>独立端点覆盖（可选）</span>
                    <input
                      className="text-input"
                      type="text"
                      inputMode="url"
                      value={endpoints[meta.protocol] ?? ''}
                      disabled={saving}
                      placeholder={baseUrl}
                      onChange={event => setEndpoints(current => ({ ...current, [meta.protocol]: event.target.value }))}
                    />
                  </label>
                  {agent === 'codex' ? (
                    <label className="field">
                      <span>Codex 模型目录路径</span>
                      <input className="text-input" value={codexCatalogPath} disabled={saving} onChange={event => setCodexCatalogPath(event.target.value)} />
                    </label>
                  ) : null}
                  {agent === 'claude-code' ? (
                    <SonnetModelField value={claudeSonnetModel} disabled={saving} onChange={setClaudeSonnetModel} />
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>

      <div className="row-actions" style={{ marginTop: 12 }}>
        <button type="submit" className="btn primary" disabled={saving}>{saving ? '保存中…' : '保存统一配置'}</button>
        <button type="button" className="btn ghost" disabled={saving} onClick={onCancel}>取消</button>
      </div>
      {error !== null ? <div className="error-card" role="alert">{error}</div> : null}
    </form>
  );
}

function ModelRow({ model, onEdit, onDelete, readOnly = false }: { model: ModelDetail; onEdit: () => void; onDelete?: () => void; readOnly?: boolean }): React.ReactElement {
  return (
    <div className="model-row">
      <span className="model-mark"><Icon name="sparkle" size={14} /></span>
      <span className="model-row-main">
        <strong>{model.name}</strong>
        <code>{model.id}</code>
        {model.reasoningEfforts === undefined || model.reasoningEfforts.length === 0 ? null : <small>思考：{model.reasoningEfforts.join(' · ')}</small>}
      </span>
      {readOnly ? <span className="badge off">只读</span> : (
        <span className="model-row-actions">
          <button type="button" className="btn small ghost" onClick={onEdit}>编辑</button>
          {onDelete === undefined ? null : <button type="button" className="btn small ghost danger-text" onClick={onDelete}>删除</button>}
        </span>
      )}
    </div>
  );
}

function ModelForm({ draft, saving, onChange, onCancel, onSave }: { draft: ModelDetail; saving: boolean; onChange: (draft: ModelDetail) => void; onCancel: () => void; onSave: (draft: ModelDetail) => void }): React.ReactElement {
  return (
    <form className="model-form" onSubmit={event => { event.preventDefault(); if (!saving) onSave(draft); }}>
      <div className="form-grid">
        <label className="field">
          <span>模型 ID / slug</span>
          <input className="text-input" value={draft.id} disabled={saving} onChange={(event) => onChange({ ...draft, id: event.target.value })} placeholder="例如 deepseek-v4.1-flash" required />
        </label>
        <label className="field">
          <span>显示名称</span>
          <input className="text-input" value={draft.name} disabled={saving} onChange={(event) => onChange({ ...draft, name: event.target.value })} placeholder="例如 DeepSeek V4.1 Flash" />
        </label>
      </div>
      <ReasoningEffortPicker values={draft.reasoningEfforts ?? []} onChange={(reasoningEfforts) => onChange({ ...draft, reasoningEfforts })} disabled={saving} />
      <div className="row-actions">
        <button type="submit" className="btn primary" disabled={saving}>{saving ? '保存中…' : '保存 Model'}</button>
        <button type="button" className="btn" disabled={saving} onClick={onCancel}>取消</button>
      </div>
    </form>
  );
}

function ReasoningEffortPicker({ values, onChange, disabled = false }: { values: string[]; onChange: (values: string[]) => void; disabled?: boolean }): React.ReactElement {
  const custom = values.filter((value) => !(REASONING_OPTIONS as readonly string[]).includes(value));
  const toggle = (value: string): void => onChange(values.includes(value) ? values.filter((item) => item !== value) : [...values, value]);
  return (
    <fieldset className="reasoning-picker" disabled={disabled}>
      <legend>思考强度（可选，可多选）</legend>
      <div className="reasoning-options">
        {REASONING_OPTIONS.map((value) => (
          <label key={value} className="checkbox">
            <input type="checkbox" checked={values.includes(value)} onChange={() => toggle(value)} />
            {value}
          </label>
        ))}
      </div>
      <label className="field">
        <span>自定义等级（逗号分隔）</span>
        <input className="text-input" value={custom.join(', ')} onChange={(event) => {
          const next = event.target.value.split(',').map((item) => item.trim()).filter(Boolean);
          onChange([...values.filter((item) => (REASONING_OPTIONS as readonly string[]).includes(item)), ...next]);
        }} placeholder="例如 reasoning-v2" />
      </label>
    </fieldset>
  );
}

type DshModelDetail = ModelDetail & { contextWindow?: number; maxTokens?: number; images?: boolean };

function ProviderModelRows({ provider, editable, onEdit, onDefault }: { provider: DshProviderView; editable: boolean; onEdit: (model: DshModelDetail) => void; onDefault: (model: string) => void }): React.ReactElement {
  const models = Array.isArray(provider.provider['models'])
    ? (provider.provider['models'] as Record<string, unknown>[]).filter((model) => typeof model['id'] === 'string').map((model) => ({
      id: String(model['id']),
      name: String(model['name'] ?? model['id']),
      images: Array.isArray(model['input']) && model['input'].includes('image'),
      reasoningEfforts: model['reasoningEfforts'] !== null && typeof model['reasoningEfforts'] === 'object' ? Object.keys(model['reasoningEfforts'] as Record<string, unknown>) : undefined,
      ...(Number.isSafeInteger(model['contextWindow']) && Number(model['contextWindow']) > 0 ? { contextWindow: Number(model['contextWindow']) } : {}),
      ...(Number.isSafeInteger(model['maxTokens']) && Number(model['maxTokens']) > 0 ? { maxTokens: Number(model['maxTokens']) } : {}),
    }))
    : provider.defaultModel.model === '' ? [] : [{ id: provider.defaultModel.model, name: provider.defaultModel.model }];
  return (
    <div className="model-list">
      {models.length === 0 ? <div className="model-empty">DSH 未返回模型。</div> : models.map((model) => (
        <div key={model.id}>
          <ModelRow model={model} onEdit={() => onEdit(model)} readOnly={!editable} />
          {editable && (provider.defaultModel.provider !== provider.providerKey || model.id !== provider.defaultModel.model) ? (
            <button type="button" className="btn small ghost" onClick={() => onDefault(model.id)}>将 {model.id} 设为默认</button>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function formatCapacity(value: number): string {
  if (value >= 1_000_000) {
    const millions = value / 1_000_000;
    return `${millions >= 10 ? millions.toFixed(0) : millions.toFixed(2).replace(/\.00$/, '')}M`;
  }
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`;
  return String(value);
}

function DshCreateProviderForm({ view, onSaved, onReload }: { view: DshSettingsView; onSaved: (providerKey: string) => void; onReload: () => void }): React.ReactElement {
  const [form, setForm] = useState({ name: '', baseUrl: '', models: '', apiKey: '' });
  const [dshModels, setDshModels] = useState(new Map<string, { images: boolean; maxTokens: string }>());
  const [dshProtocol, setDshProtocol] = useState<DshProviderSetup['api']>('openai-completions');
  const [requestId] = useState(() => randomUuid());
  const [credentialPending, setCredentialPending] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [stale, setStale] = useState(false);
  const submitLock = useRef(false);
  const name = form.name.trim();
  const baseUrl = form.baseUrl.trim();
  const models = form.models.split(',').map(value => value.trim()).filter(Boolean);
  const apiKey = form.apiKey.trim() === '' ? {} : { apiKey: form.apiKey };
  const profileDisabled = saving || credentialPending;

  const submit = async (): Promise<void> => {
    if (submitLock.current || saving) return;
    if (name === '' || baseUrl === '' || models.length === 0 || (credentialPending && !apiKey.apiKey)) {
      setError(name === '' ? '请填写 Provider 名称。' : baseUrl === '' ? '请填写 Base URL。' : models.length === 0 ? '请至少填写一个模型 ID。' : 'Provider 已创建，请填写 API Key 后重试保存密钥。');
      return;
    }
    if (!validateUrl(baseUrl)) { setError('Base URL 必须是有效的 http:// 或 https:// 地址。'); return; }
    const invalid = [...dshModels.values()].some(model => model.maxTokens !== '' && (!/^\d+$/.test(model.maxTokens) || Number(model.maxTokens) < 1 || !Number.isSafeInteger(Number(model.maxTokens))));
    if (invalid) { setError('最大输出 tokens 必须是大于 0 的整数。'); return; }
    submitLock.current = true;
    setSaving(true); setError(null); setStale(false);
    try {
      const configuredModels = models.map(id => {
        const model = dshModels.get(id);
        return model === undefined ? id : { id, input: dshModelInput(model.images), ...(model.maxTokens === '' ? {} : { maxTokens: Number(model.maxTokens) }) };
      });
      const result = await api.setupDshProvider({ targetId: view.target.id, expectedRevision: view.providerRevision, requestId, name, baseURL: baseUrl, api: dshProtocol, models: configuredModels, ...apiKey });
      if (result.credential === 'unconfirmed') {
        setCredentialPending(true);
        setError('Provider 已创建。DSH 未确认密钥保存，请重试。');
        return;
      }
      onSaved(result.providerKey);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setStale((cause as { status?: number } | null)?.status === 409);
    } finally {
      submitLock.current = false; setSaving(false);
    }
  };

  return (
    <form className="provider-create-form" data-testid="provider-create-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
      <div className="form-grid">
        <label className="field"><span>Provider 名称</span><input className="text-input" data-testid="provider-name" value={form.name} disabled={profileDisabled} onChange={event => { setForm(current => ({ ...current, name: event.target.value })); setError(null); }} placeholder="例如 TokenRhythm" /></label>
        <label className="field"><span>Base URL</span><input className="text-input" data-testid="provider-baseurl" type="text" inputMode="url" value={form.baseUrl} disabled={profileDisabled} onChange={event => { setForm(current => ({ ...current, baseUrl: event.target.value })); setError(null); }} placeholder="https://provider.example/v1" /></label>
        <label className="field"><span>模型 ID</span><input className="text-input" data-testid="provider-models" value={form.models} disabled={profileDisabled} onChange={event => { setForm(current => ({ ...current, models: event.target.value })); setError(null); }} placeholder="多个模型 ID 用逗号分隔" /></label>
        <label className="field"><span>API Key</span><input className="text-input" data-testid="provider-key" type="password" autoComplete="new-password" value={form.apiKey} disabled={saving} onChange={event => { setForm(current => ({ ...current, apiKey: event.target.value })); setError(null); }} /></label>
      </div>
      {[...new Set(models)].map(id => {
        const model = dshModels.get(id) ?? { images: false, maxTokens: '' };
        const update = (change: Partial<typeof model>): void => setDshModels(current => new Map(current).set(id, { ...model, ...change }));
        return (
          <fieldset key={id} className="provider-protocols" disabled={profileDisabled}>
            <legend>{id}</legend>
            <div className="form-grid">
              <DshModelInputField images={model.images} disabled={profileDisabled} onChange={images => update({ images })} />
              <label className="field"><span>最大输出 tokens</span><input className="text-input" type="number" min={1} step={1} value={model.maxTokens} onChange={event => update({ maxTokens: event.target.value })} /></label>
            </div>
          </fieldset>
        );
      })}
      <details className="provider-create-advanced">
        <summary className="link-button">接口协议</summary>
        <fieldset className="provider-protocols" disabled={profileDisabled}>
          <legend>DSH 接口协议</legend>
          <select className="text-input" aria-label="接口协议" value={dshProtocol} onChange={event => setDshProtocol(event.target.value as DshProviderSetup['api'])}>
            {DSH_PROTOCOLS.map(protocol => <option key={protocol.id} value={protocol.id}>{protocol.label}</option>)}
          </select>
        </fieldset>
      </details>
      <div className="row-actions provider-create-actions">
        <button type="submit" className="btn primary" data-testid="provider-create" disabled={saving}>{saving ? '保存中…' : credentialPending ? '重试保存密钥' : '创建 Provider'}</button>
        {stale ? <button type="button" className="btn small" onClick={onReload}>刷新配置</button> : null}
      </div>
      {error === null ? null : <div className="error-card" role="alert">{error}</div>}
    </form>
  );
}

function DshHarnessCard({ dsh, dshLink, setDshLink, dshError, setDshError, provider, onReload, onSelectProvider }: {
  dsh: { connected: boolean; mode: string; url: string | null; version?: string } | null;
  dshLink: string;
  setDshLink: (value: string) => void;
  dshError: string | null;
  setDshError: (value: string | null) => void;
  provider: DshProviderView | null;
  onReload: () => void;
  onSelectProvider: (key: string | undefined) => void;
}): React.ReactElement {
  const [open, setOpen] = useState(true);
  const [showCreate, setShowCreate] = useState(false);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraftState] = useState({ model: '', efforts: '', contextWindow: '', maxTokens: '', images: false });
  const [baselineDraft, setBaselineDraft] = useState<typeof draft | null>(null);
  const [editBase, setEditBase] = useState<{ view: DshSettingsView; originalModel: string } | null>(null);
  const [preview, setPreview] = useState<{ kind: 'provider'; input: DshProviderUpdate; view: DshSettingsPreview } | { kind: 'default'; input: DshDefaultModelUpdate; view: DshSettingsPreview } | null>(null);
  const operationLock = useRef(false);
  const connectLock = useRef(false);
  const setDraft = (value: typeof draft): void => { setDraftState(value); setPreview(null); };

  const connect = async (): Promise<void> => {
    if (connectLock.current || dshLink.trim() === '') return;
    connectLock.current = true; setConnecting(true); setDshError(null);
    try { await api.dshConnect(dshLink.trim()); setDshLink(''); onReload(); }
    catch (cause) { setDshError(cause instanceof Error ? cause.message : String(cause)); }
    finally { connectLock.current = false; setConnecting(false); }
  };

  useEffect(() => {
    if (provider === null || editing) return;
    setDraftState({
      model: provider.defaultModel.model,
      efforts: provider.reasoningEfforts.join(', '),
      contextWindow: provider.contextWindow === undefined ? '' : String(provider.contextWindow),
      maxTokens: provider.maxTokens === undefined ? '' : String(provider.maxTokens),
      images: false,
    });
  }, [provider, editing]);

  const save = (): void => {
    if (operationLock.current || editBase === null || baselineDraft === null) return;
    if (draft.model.trim() === '') { setError('请填写模型 ID。'); return; }
    for (const [label, value] of [['上下文长度', draft.contextWindow], ['输出上限', draft.maxTokens]] as const) {
      if (value !== '' && (!/^\d+$/.test(value) || Number(value) < 1 || !Number.isSafeInteger(Number(value)))) { setError(label + '必须是大于 0 的整数。'); return; }
    }
    operationLock.current = true; setSaving(true); setError(null);
    const input: DshProviderUpdate = {
      targetId: editBase.view.target.id,
      expectedRevision: editBase.view.providerRevision,
      providerKey: editBase.view.providerKey,
      previousModel: editBase.originalModel,
      model: draft.model.trim(),
      ...(draft.efforts === baselineDraft.efforts ? {} : { reasoningEfforts: draft.efforts.split(',').map(value => value.trim()).filter(Boolean) }),
      ...(draft.contextWindow === baselineDraft.contextWindow ? {} : { contextWindow: draft.contextWindow === '' ? null : Number(draft.contextWindow) }),
      ...(draft.maxTokens === baselineDraft.maxTokens ? {} : { maxTokens: draft.maxTokens === '' ? null : Number(draft.maxTokens) }),
      ...(draft.images === baselineDraft.images ? {} : { input: dshModelInput(draft.images) }),
    };
    void api.previewDshProvider(input).then(view => setPreview({ kind: 'provider', input, view })).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause))).finally(() => { operationLock.current = false; setSaving(false); });
  };

  const setDefault = (model: string): void => {
    if (operationLock.current || provider === null) return;
    operationLock.current = true;
    const input: DshDefaultModelUpdate = { targetId: provider.target.id, expectedRevision: provider.defaultModelRevision, providerKey: provider.providerKey, model };
    setSaving(true); setError(null);
    void api.previewDshDefault(input).then(view => setPreview({ kind: 'default', input, view })).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause))).finally(() => { operationLock.current = false; setSaving(false); });
  };

  const apply = (): void => {
    if (operationLock.current || preview === null) return;
    operationLock.current = true; setSaving(true); setError(null);
    const pending = preview.kind === 'provider' ? api.updateDshProvider(preview.input) : api.updateDshDefault(preview.input);
    void pending.then(() => { setPreview(null); setEditing(false); onReload(); }).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause))).finally(() => { operationLock.current = false; setSaving(false); });
  };

  const editModel = (model: DshModelDetail): void => {
    if (provider === null) return;
    const nextDraft = {
      model: model.id,
      efforts: model.reasoningEfforts?.join(', ') ?? (provider.provider['reasoningEfforts'] !== null && typeof provider.provider['reasoningEfforts'] === 'object' ? Object.keys(provider.provider['reasoningEfforts'] as object).join(', ') : ''),
      contextWindow: model.contextWindow === undefined ? '' : String(model.contextWindow),
      maxTokens: model.maxTokens === undefined ? '' : String(model.maxTokens),
      images: model.images === true,
    };
    setDraft(nextDraft); setBaselineDraft(nextDraft);
    setEditBase({ view: provider, originalModel: model.id });
    setError(null); setEditing(true);
  };

  const editable = provider !== null && !provider.official && provider.writable;
  const providerChoices = provider === null ? [] : provider.providers?.some(item => item.id === provider.providerKey) ? provider.providers : [{ id: provider.providerKey, name: provider.providerKey }, ...provider.providers ?? []];

  return (
    <div className="dsh-harness-stack" data-testid="harness-provider-dsh">
      <section className="panel dsh-compact-bar">
        <div className="dsh-connection-head">
          <div className="dsh-connection-title">
            <AgentMark agent="dsh" size="sm" strong={dsh?.connected === true} />
            <div>
              <strong>DeepSeek Harness Host</strong>
              <small className="muted">原生 Provider 由 DSH Host 托管，与上方统一 Provider 保持一致管理体验</small>
            </div>
          </div>
          <div className="row-actions">
            <span className={'badge ' + (dsh?.connected === true ? '' : 'warn')}>{dsh?.connected === true ? '已连接' : '未连接'}</span>
            {provider !== null ? (
              <select
                aria-label="DSH Provider"
                className="text-input dsh-provider-select"
                value={provider.providerKey}
                onChange={event => onSelectProvider(event.target.value === provider.defaultModel.provider ? undefined : event.target.value)}
              >
                {providerChoices.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            ) : null}
            {provider?.writable ? (
              <button type="button" className="btn small" onClick={() => { setShowCreate(!showCreate); if (showCreate) onReload(); }}>
                {showCreate ? '收起' : '新增 Provider'}
              </button>
            ) : null}
            {dsh?.url ? <a className="btn small ghost" href={dsh.url} target="_blank" rel="noreferrer">原版界面</a> : null}
          </div>
        </div>

        {dsh?.connected !== true ? (
          <div style={{ marginTop: 10 }}>
            <details>
              <summary className="link-button">自动发现失败？手动连接 DSH</summary>
              <div className="row-actions" style={{ marginTop: 10 }}>
                <input aria-label="DSH 启动访问链接" className="text-input" style={{ flex: '1 1 320px', width: 'auto' }} placeholder="粘贴 DSH 启动时打印的访问链接" value={dshLink} onChange={(event) => setDshLink(event.target.value)} />
                <button type="button" className="btn primary" disabled={dshLink.trim() === '' || connecting} onClick={() => void connect()}>{connecting ? '连接中…' : '连接 DSH'}</button>
              </div>
            </details>
            {dshError !== null ? <div className="error-card" role="alert">{dshError}</div> : null}
          </div>
        ) : null}

        {provider?.writable && showCreate ? (
          <DshCreateProviderForm view={provider} onReload={onReload} onSaved={key => { setShowCreate(false); onSelectProvider(key); void refreshAppData(); }} />
        ) : null}
      </section>

      {provider !== null ? (
        <article className={'provider-tree ' + (open ? 'open' : '')}>
          <button type="button" className="provider-tree-head" onClick={() => setOpen((value) => !value)} aria-expanded={open}>
            <Icon name={open ? 'chevronDown' : 'chevronRight'} size={15} />
            <span className="provider-tree-title">
              <strong>{String(provider.provider['displayName'] ?? provider.providerKey)}</strong>
              <small>{String(provider.provider['baseURL'] ?? 'DSH 原生配置')}</small>
            </span>
            <span className="provider-agent-chips">
              <span className="provider-agent-chip">
                <AgentMark agent="dsh" size="sm" />
                <span>DSH</span>
              </span>
            </span>
            <span className="provider-tree-meta">
              <span className={'badge ' + (provider.official ? '' : 'warn')}>{provider.official ? '官方 Provider' : '第三方 Provider'}</span>
            </span>
          </button>
          {open ? (
            <div className="provider-tree-body">
              <div className="provider-facts">
                <span>DSH · {provider.providerKey}</span>
                <span className="provider-note">{provider.official ? '思考等级、上下文和输出上限来自 DeepSeek 官方适配器' : '思考等级、上下文和输出上限来自此 Provider 的模型声明'}</span>
                {editable ? (
                  <span className="provider-facts-actions">
                    <button type="button" className="btn small ghost" disabled={saving} onClick={() => { setPreview(null); if (editing) setEditing(false); else editModel({ id: provider.defaultModel.model, name: provider.defaultModel.model }); }}>
                      {editing ? '收起编辑' : '调整第三方能力'}
                    </button>
                  </span>
                ) : null}
              </div>
              <div className="dsh-capabilities">
                <div><b>思考等级</b><span>{provider.reasoningEfforts.length === 0 ? '未声明' : provider.reasoningEfforts.join(' · ')}</span></div>
                <div><b>上下文</b><span>{provider.contextWindow === undefined ? '未声明' : formatCapacity(provider.contextWindow)}</span></div>
                <div><b>输出上限</b><span>{provider.maxTokens === undefined ? '未声明' : formatCapacity(provider.maxTokens)}</span></div>
              </div>
              <div className="model-tree">
                <div className="model-tree-head">
                  <div><strong>模型列表</strong><small>当前 DSH Provider 模型能力</small></div>
                  <span className="badge off">{provider.defaultModel.provider === provider.providerKey ? provider.defaultModel.model || '未选择模型' : '此 Provider 未设为默认'}</span>
                </div>
                <ProviderModelRows provider={provider} editable={editable && !saving} onEdit={editModel} onDefault={setDefault} />
              </div>
              {editable ? <DshProviderCredentials key={`${provider.target.id}:${provider.providerKey}:${String(provider.provider['apiKeyEnv'])}`} view={provider} onReload={onReload} /> : null}
              {editing && !provider.official ? (
                <div className="dsh-capability-editor">
                  <div className="form-grid">
                    <label className="field"><span>模型 ID</span><input className="text-input" value={draft.model} disabled={saving} onChange={(event) => setDraft({ ...draft, model: event.target.value })} /></label>
                    <label className="field"><span>上下文长度</span><input className="text-input" inputMode="numeric" value={draft.contextWindow} disabled={saving} onChange={(event) => setDraft({ ...draft, contextWindow: event.target.value })} placeholder="1000000" /></label>
                    <label className="field"><span>输出上限</span><input className="text-input" inputMode="numeric" value={draft.maxTokens} disabled={saving} onChange={(event) => setDraft({ ...draft, maxTokens: event.target.value })} placeholder="128000" /></label>
                    <DshModelInputField images={draft.images} disabled={saving} onChange={images => setDraft({ ...draft, images })} />
                  </div>
                  <ReasoningEffortPicker disabled={saving} values={draft.efforts.split(',').map((item) => item.trim()).filter(Boolean)} onChange={(values) => setDraft({ ...draft, efforts: values.join(', ') })} />
                  <div className="row-actions"><button type="button" className="btn primary" disabled={saving} onClick={save}>{saving ? '检查中…' : '查看变更'}</button></div>
                </div>
              ) : null}
              {preview !== null ? (
                <div className="panel panel-pad" data-testid="dsh-settings-preview">
                  <h3>{preview.kind === 'default' ? '设为新会话默认模型' : '修改模型能力'}</h3>
                  <p>目标 Host：{preview.view.target.url}</p>
                  <table>
                    <thead><tr><th>字段</th><th>当前值</th><th>修改后</th></tr></thead>
                    <tbody>
                      {preview.view.changes.map(change => (
                        <tr key={change.path.join('/')}>
                          <td>{change.path.join(' / ')}</td>
                          <td><pre>{JSON.stringify(change.before, null, 2) ?? '未指定'}</pre></td>
                          <td><pre>{JSON.stringify(change.after, null, 2)}</pre></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <div className="row-actions">
                    <button type="button" className="btn primary" disabled={saving} onClick={apply}>确认保存</button>
                    <button type="button" className="btn" disabled={saving} onClick={() => setPreview(null)}>取消</button>
                  </div>
                </div>
              ) : null}
              {error !== null ? (
                <div className="error-card" role="alert">
                  {error}
                  <button type="button" className="btn small" disabled={saving} onClick={() => {
                    setSaving(true);
                    void api.dshProvider(provider.providerKey).then(view => {
                      if (view.target.id !== provider.target.id || view.providerKey !== provider.providerKey) throw new Error('DSH Host 或 Provider 已变化，请重新选择后核对。');
                      if (editBase !== null) setEditBase({ ...editBase, view });
                      setPreview(null); setError(null); onReload();
                    }).catch((cause: unknown) => setError(String(cause))).finally(() => setSaving(false));
                  }}>刷新并重新核对</button>
                </div>
              ) : null}
            </div>
          ) : null}
        </article>
      ) : null}
    </div>
  );
}

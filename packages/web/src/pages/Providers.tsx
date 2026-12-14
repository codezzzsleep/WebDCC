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

const PROTOCOLS = [
  { id: 'openai-responses', label: 'OpenAI Responses' },
  { id: 'anthropic-messages', label: 'Anthropic Messages' },
  { id: 'gemini-api', label: 'Gemini API' },
] as const;

type ModelDetail = { id: string; name: string; reasoningEfforts?: string[] };
type ProviderEdit = { name?: string; endpoint?: { protocol: keyof ProviderEndpointMap; url: string }; apiKey?: string; claudeSonnetModel?: string | null };
const REASONING_OPTIONS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
type DshProviderView = DshSettingsView;

function modelDetails(provider: ProviderDto): ModelDetail[] {
  return provider.models.map((id) => provider.modelDetails?.find((model) => model.id === id) ?? { id, name: id });
}

function providerProtocol(agent: Exclude<AgentKey, 'dsh'>): keyof ProviderEndpointMap {
  return agent === 'antigravity' ? 'gemini-api' : agent === 'codex' ? 'openai-responses' : 'anthropic-messages';
}

function endpoint(provider: ProviderDto, agent: Exclude<AgentKey, 'dsh'>): string {
  return provider.endpoints?.[providerProtocol(agent)] ?? provider.baseUrl;
}

function agentStatus(agent: AgentKey, meta: ReturnType<typeof useAppData>['meta'], dsh: ReturnType<typeof useAppData>['dsh'], providers: ProviderDto[]): { label: string; detail: string; enabled: boolean } {
  const info = meta?.agents[agent];
  const installed = info !== undefined && info.installed !== false;
  if (agent === 'dsh') return { label: installed && dsh?.connected === true ? '已连接' : '未连接', detail: installed && dsh?.connected === true ? 'DSH 原生 Provider' : '连接 DSH 后查看配置', enabled: installed && dsh?.connected === true };
  const count = providers.filter((provider) => isCompatible(agent, provider)).length;
  return { label: installed ? '可用' : '不可用', detail: count + ' 个 Provider', enabled: installed };
}

/** 三层结构：Harness → Provider → Model。 */
export function ProvidersPage({ initialHarness = 'codex' }: { initialHarness?: AgentKey }): React.ReactElement {
  const { meta, providers, dsh } = useAppData();
  const [harness, setHarness] = useState<AgentKey>(initialHarness);
  const [dshLink, setDshLink] = useState('');
  const [dshError, setDshError] = useState<string | null>(null);
  const [dshProvider, setDshProvider] = useState<DshProviderView | null>(null);
  const [selectedDshProvider, setSelectedDshProvider] = useState<string | undefined>();
  const [scanInfo, setScanInfo] = useState<string | null>(null);
  const [showCreate, setShowCreate] = useState(false);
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
    return () => { mounted.current = false; dshRequest.current += 1; scanRequest.current += 1; scanLock.current = false; };
  }, []);

  useEffect(() => {
    if (harness === 'dsh') void refreshDsh();
  }, [harness]);

  const reload = (): void => {
    void refreshProviders();
    void refreshDsh();
    void refreshAppData();
    if (harness === 'dsh') setDshReload(value => value + 1);
  };
  useEffect(() => {
    const request = ++dshRequest.current;
    if (dsh?.connected !== true || harness !== 'dsh') { setDshProvider(null); setDshLoading(false); setDshLoadError(null); return; }
    // Do not remount the editor during a reload of the same Host and Provider.
    setDshProvider(previous => selectedDshProvider === undefined || previous?.providerKey === selectedDshProvider ? previous : null);
    setDshLoading(true); setDshLoadError(null);
    void api.dshProvider(selectedDshProvider).then(view => {
      if (mounted.current && request === dshRequest.current) setDshProvider(view);
    }).catch((cause: unknown) => {
      if (mounted.current && request === dshRequest.current) setDshLoadError(cause instanceof Error ? cause.message : String(cause));
    }).finally(() => { if (mounted.current && request === dshRequest.current) setDshLoading(false); });
  }, [dsh?.connected, harness, selectedDshProvider, dshReload]);

  const compatible = useMemo(() => providers.filter((provider) => isCompatible(harness, provider)), [harness, providers]);
  return (
    <main className="main" data-testid="providers-page">
      <div className="mobile-only session-header" style={{ borderBottom: 0 }}><div className="session-header-row"><button type="button" className="icon-btn drawer-toggle" aria-label="会话列表" onClick={() => store.setDrawer(true)}><Icon name="menu" size={18} /></button></div></div>
      <div className="settings"><div className="settings-inner providers-settings">
        <div className="row-actions"><div><h1>Harness · Provider · Model</h1><p className="lead">先选择 Harness，再管理它的 Provider；同一个 Base URL 可以拥有多个独立模型。</p>{meta !== null ? <p className="muted" style={{ fontSize: 12 }}>版本 {meta.version} · commit {meta.commit} · 构建于 {meta.builtAt}</p> : null}</div><Link to="/settings/diagnostics" className="btn small ghost"><Icon name="tool" size={14} />诊断与排查</Link></div>
        <div className="harness-tabs" role="tablist" aria-label="选择 Harness">
          {AGENT_IDS.map((id) => {
            const status = agentStatus(id, meta, dsh, providers);
            return <button key={id} type="button" role="tab" aria-selected={harness === id} className={'harness-tab ' + (harness === id ? 'active' : '')} onClick={() => setHarness(id)}><AgentMark agent={id} size="md" strong={harness === id} /><span className="harness-tab-body"><strong>{agentText(id).name}</strong><small>{status.detail}</small></span><span className={'badge ' + (status.enabled ? '' : 'off')}>{status.label}</span></button>;
          })}
        </div>
        {scanRunning ? <p role="status">正在扫描 Provider…</p> : null}{harness === 'dsh' && dshLoading ? <p role="status">正在读取 DSH Provider…</p> : null}{harness === 'dsh' && dshLoadError !== null ? <div className="error-card" role="alert">{dshLoadError}<button type="button" className="btn small" onClick={reload}>重试</button></div> : null}{harness === 'dsh' ? <DshHarness key={`${dshProvider?.target.id}:${dshProvider?.providerKey}`} dsh={dsh} dshLink={dshLink} setDshLink={setDshLink} dshError={dshError} setDshError={setDshError} provider={dshProvider} onReload={reload} onSelectProvider={setSelectedDshProvider} /> : (
          <section className="panel provider-tree-panel" aria-label={agentText(harness).name + ' Provider'} data-testid={'harness-provider-' + harness}>
            <div className="panel-head"><div><h2>{agentText(harness).name} <span className="muted">/ Provider</span></h2><small className="panel-subtitle">连接信息在 Provider 层，模型信息在 Model 层</small></div><div className="row-actions">{scanInfo !== null ? <span className="muted" style={{ fontSize: 12 }}>{scanInfo}</span> : null}<button type="button" className="btn small ghost" data-testid="provider-scan" disabled={scanRunning} onClick={() => void scanProviders()}><Icon name="refresh" size={14} /> 扫描</button><button type="button" className="btn small ghost" data-testid="provider-restore" disabled={scanRunning} onClick={() => void scanProviders(true)}>恢复已忽略</button><button type="button" className="btn small" onClick={() => setShowCreate((value) => !value)}>{showCreate ? '收起' : '新增 Provider'}</button></div></div>
            {showCreate ? <CreateProviderForm key={harness} agent={harness} onSaved={() => { setShowCreate(false); reload(); }} /> : null}
            <div className="provider-tree-list">{compatible.length === 0 ? <div className="empty-state provider-empty"><strong>还没有 {agentText(harness).name} Provider</strong><span>点击“新增 Provider”填写连接信息，之后在 Provider 里面添加 Model。</span></div> : null}{compatible.map((provider) => <ProviderTree key={provider.id} provider={provider} agent={harness} onSaved={reload} />)}</div>
          </section>
        )}
      </div></div>
    </main>
  );
}

type CreateProviderFormProps =
  | { agent: Exclude<AgentKey, 'dsh'>; onSaved: () => void }
  | { agent: 'dsh'; view: DshSettingsView; onSaved: (providerKey: string) => void; onReload: () => void };

const dshModelInput = (images: boolean): DshModelInput[] => images ? ['text', 'image'] : ['text'];

function DshModelInputField({ images, disabled, onChange }: { images: boolean; disabled: boolean; onChange: (images: boolean) => void }): React.ReactElement {
  return <label className="field"><span>输入类型</span><select aria-label="输入类型" className="text-input" value={images ? 'text-image' : 'text'} disabled={disabled} onChange={event => onChange(event.target.value === 'text-image')}>
    <option value="text">文字</option><option value="text-image">文字和图片</option>
  </select></label>;
}

function CreateProviderForm(props: CreateProviderFormProps): React.ReactElement {
  const [form, setForm] = useState({ name: '', baseUrl: '', models: '', apiKey: '', codexCatalogPath: '', claudeSonnetModel: '' });
  const [dshModels, setDshModels] = useState(new Map<string, { images: boolean; maxTokens: string }>());
  const [protocols, setProtocols] = useState<(keyof ProviderEndpointMap)[]>(() => props.agent === 'dsh' ? [] : [providerProtocol(props.agent)]);
  const [dshProtocol, setDshProtocol] = useState<DshProviderSetup['api']>('openai-completions');
  const [requestId] = useState(() => props.agent === 'dsh' ? randomUuid() : '');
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
  const ready = name !== '' && baseUrl !== '' && (props.agent === 'dsh' ? models.length > 0 : protocols.length > 0)
    && (!protocols.includes('gemini-api') || apiKey.apiKey !== undefined)
    && (!credentialPending || apiKey.apiKey !== undefined);

  const change = (field: keyof typeof form, value: string) => { setForm(current => ({ ...current, [field]: value })); setError(null); };
  const toggle = (protocol: keyof ProviderEndpointMap) => setProtocols(current => current.includes(protocol) ? current.filter(item => item !== protocol) : [...current, protocol]);
  const submit = async (): Promise<void> => {
    if (submitLock.current || saving) return;
    if (!ready) {
      setError(name === '' ? '请填写 Provider 名称。' : baseUrl === '' ? '请填写 Base URL。' : props.agent === 'dsh' && models.length === 0 ? '请至少填写一个模型 ID。' : protocols.includes('gemini-api') && !apiKey.apiKey ? '请填写 Gemini API Key。' : credentialPending ? 'Provider 已创建，请填写 API Key 后重试保存密钥。' : '请至少选择一种接口协议。');
      return;
    }
    try { const parsed = new URL(baseUrl); if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(); }
    catch { setError('Base URL 必须是有效的 http:// 或 https:// 地址。'); return; }
    if (props.agent === 'dsh') {
      const invalid = [...dshModels.values()].some(model => model.maxTokens !== '' && (!/^\d+$/.test(model.maxTokens) || Number(model.maxTokens) < 1 || !Number.isSafeInteger(Number(model.maxTokens))));
      if (invalid) { setError('最大输出 tokens 必须是大于 0 的整数。'); return; }
    }
    submitLock.current = true;
    setSaving(true);
    setError(null);
    setStale(false);
    try {
      if (props.agent === 'dsh') {
        const configuredModels = models.map(id => {
          const model = dshModels.get(id);
          return model === undefined ? id : { id, input: dshModelInput(model.images), ...(model.maxTokens === '' ? {} : { maxTokens: Number(model.maxTokens) }) };
        });
        const result = await api.setupDshProvider({ targetId: props.view.target.id, expectedRevision: props.view.providerRevision, requestId, name, baseURL: baseUrl, api: dshProtocol, models: configuredModels, ...apiKey });
        if (result.credential === 'unconfirmed') {
          setCredentialPending(true);
          setError('Provider 已创建。DSH 未确认密钥保存，请重试。');
          return;
        }
        props.onSaved(result.providerKey);
      } else {
        await api.createProvider({ name, baseUrl, protocols, models, ...apiKey,
          ...(models.length === 0 ? {} : { modelDetails: models.map(id => ({ id, name: id })) }),
          ...(form.codexCatalogPath.trim() === '' ? {} : { codexCatalogPath: form.codexCatalogPath.trim() }),
          ...(props.agent !== 'claude-code' || form.claudeSonnetModel.trim() === '' ? {} : { claudeSonnetModel: form.claudeSonnetModel.trim() }),
        });
        props.onSaved();
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setStale(props.agent === 'dsh' && (cause as { status?: number } | null)?.status === 409);
    } finally {
      submitLock.current = false;
      setSaving(false);
    }
  };
  return <form className="provider-create-form" data-testid="provider-create-form" onSubmit={event => { event.preventDefault(); void submit(); }}>
    <div className="form-grid">
      <label className="field"><span>Provider 名称</span><input className="text-input" data-testid="provider-name" value={form.name} disabled={profileDisabled} aria-invalid={error !== null && form.name.trim() === ''} onChange={event => change('name', event.target.value)} placeholder="例如 TokenRhythm" /></label>
      <label className="field"><span>Base URL</span><input className="text-input" data-testid="provider-baseurl" type="text" inputMode="url" value={form.baseUrl} disabled={profileDisabled} aria-invalid={error !== null && form.baseUrl.trim() === ''} onChange={event => change('baseUrl', event.target.value)} placeholder="https://provider.example/v1" /></label>
      <label className="field"><span>模型 ID</span><input className="text-input" data-testid="provider-models" value={form.models} disabled={profileDisabled} aria-invalid={error !== null && props.agent === 'dsh' && models.length === 0} onChange={event => change('models', event.target.value)} placeholder="多个模型 ID 用逗号分隔" /></label>
      <label className="field"><span>API Key</span><input className="text-input" data-testid="provider-key" type="password" autoComplete="new-password" value={form.apiKey} disabled={saving} onChange={event => change('apiKey', event.target.value)} /></label>
    </div>
    {props.agent === 'dsh' ? [...new Set(models)].map(id => {
      const model = dshModels.get(id) ?? { images: false, maxTokens: '' };
      const update = (change: Partial<typeof model>): void => setDshModels(current => new Map(current).set(id, { ...model, ...change }));
      return <fieldset key={id} className="provider-protocols" disabled={profileDisabled}>
        <legend>{id}</legend>
        <div className="form-grid">
          <DshModelInputField images={model.images} disabled={profileDisabled} onChange={images => update({ images })} />
          <label className="field"><span>最大输出 tokens</span><input className="text-input" type="number" min={1} step={1} value={model.maxTokens} onChange={event => update({ maxTokens: event.target.value })} /></label>
        </div>
      </fieldset>;
    }) : null}
    <details className="provider-create-advanced">
      <summary className="link-button">高级选项</summary>
      <fieldset className="provider-protocols" disabled={profileDisabled}>
        <legend>接口协议</legend>
        {props.agent === 'dsh' ? <select className="text-input" aria-label="接口协议" value={dshProtocol} onChange={event => setDshProtocol(event.target.value as DshProviderSetup['api'])}>
          <option value="openai-completions">OpenAI Chat Completions</option>
          {PROTOCOLS.filter(protocol => protocol.id !== 'gemini-api').map(protocol => <option key={protocol.id} value={protocol.id}>{protocol.label}</option>)}
        </select> : PROTOCOLS.map(protocol => <label key={protocol.id} className="checkbox"><input type="checkbox" checked={protocols.includes(protocol.id)} onChange={() => toggle(protocol.id)} />{protocol.label}</label>)}
      </fieldset>
      {props.agent === 'codex' ? <label className="field"><span>Codex 模型目录（可选）</span><input className="text-input" value={form.codexCatalogPath} disabled={profileDisabled} onChange={event => change('codexCatalogPath', event.target.value)} /></label> : null}
      {props.agent === 'claude-code' ? <SonnetModelField value={form.claudeSonnetModel} disabled={profileDisabled} onChange={value => change('claudeSonnetModel', value)} /> : null}
    </details>
    <div className="row-actions provider-create-actions">
      <button type="submit" className="btn primary" data-testid="provider-create" disabled={saving}>{saving ? '保存中…' : credentialPending ? '重试保存密钥' : '创建 Provider'}</button>
      {props.agent === 'dsh' && stale ? <button type="button" className="btn small" onClick={props.onReload}>刷新配置</button> : null}
    </div>
    {error === null ? null : <div className="error-card" role="alert">{error}</div>}
  </form>;
}

function ProviderTree({ provider, agent, onSaved }: { provider: ProviderDto; agent: Exclude<AgentKey, 'dsh'>; onSaved: () => void }): React.ReactElement {
  const [open, setOpen] = useState(false);
  const [editProvider, setEditProvider] = useState(false);
  const [modelDraft, setModelDraft] = useState<ModelDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const operationLock = useRef(false);
  const models = modelDetails(provider);
  const saveProvider = (patch: ProviderEdit): void => {
    if (operationLock.current) return;
    if (Object.keys(patch).length === 0) { setEditProvider(false); return; }
    operationLock.current = true;
    setSaving(true); setError(null);
    void api.updateProvider(provider.id, patch).then(() => { setEditProvider(false); onSaved(); }).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause))).finally(() => { operationLock.current = false; setSaving(false); });
  };
  const saveModels = (next: ModelDetail[]): void => {
    if (operationLock.current) return;
    operationLock.current = true;
    setSaving(true); setError(null);
    void api.updateProvider(provider.id, { models: next.map((model) => model.id), modelDetails: next }).then(() => { setModelDraft(null); onSaved(); }).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause))).finally(() => { operationLock.current = false; setSaving(false); });
  };
  const saveModel = (draft: ModelDetail): void => {
    const id = draft.id.trim(); const name = draft.name.trim() || id;
    if (id === '') return;
    const duplicate = models.some((model) => model.id === id && (modelDraft === null || model.id !== modelDraft.id));
    if (duplicate) { setError('模型 ID 已存在：' + id); return; }
    const next = modelDraft !== null && models.some((model) => model.id === modelDraft.id) ? models.map((model) => model.id === modelDraft.id ? { ...draft, id, name } : model) : [...models, { ...draft, id, name }];
    saveModels(next);
  };
  const removeModel = (id: string): void => saveModels(models.filter((model) => model.id !== id));
  const localChange = (action: 'update' | 'ignore'): void => {
    if (operationLock.current) return;
    if (action === 'update' && !window.confirm('更新此 Provider 的本机地址和 Key？已有会话下次启动会使用更新后的配置；名称和自定义模型设置会保留。')) return;
    operationLock.current = true;
    setSaving(true); setError(null);
    void api.providerLocalChange(provider.id, action).then(onSaved).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause))).finally(() => { operationLock.current = false; setSaving(false); });
  };
  const removeProvider = (): void => { if (operationLock.current || !window.confirm('删除 Provider“' + provider.name + '”？已有会话使用的 Provider 无法删除。')) return; operationLock.current = true; setSaving(true); setError(null); void api.deleteProvider(provider.id).then(onSaved).catch((cause: unknown) => setError(cause instanceof Error ? cause.message : String(cause))).finally(() => { operationLock.current = false; setSaving(false); }); };
  return <article className={'provider-tree ' + (open ? 'open' : '')} data-testid={'provider-' + provider.id}><button type="button" className="provider-tree-head" onClick={() => setOpen((value) => !value)} aria-expanded={open}><Icon name={open ? 'chevronDown' : 'chevronRight'} size={15} /><span className="provider-tree-title"><strong>{provider.name}</strong><small>{endpoint(provider, agent)}</small></span><span className="provider-tree-meta">{provider.localChange?.status === 'changed' ? <span className="badge warn">本机配置已变化</span> : null}<span className="badge">{models.length} 个 Model</span><span className={'badge ' + (provider.hasKey ? '' : 'warn')}>{provider.hasKey ? 'Key ····' + (provider.keyHint ?? '') : '缺少 Key'}</span></span></button>{open ? <div className="provider-tree-body"><div className="provider-facts"><span>{sourceLabel(provider.source)}</span>{provider.protocols.map((protocol) => <span key={protocol} className="protocol-chip">{protocol}</span>)}{provider.note !== undefined ? <span className="provider-note">{provider.note}</span> : null}<span className="provider-facts-actions"><button type="button" className="btn small ghost" onClick={() => setEditProvider((value) => !value)}>{editProvider ? '收起编辑' : '编辑 Provider'}</button><button type="button" className="btn small ghost danger-text" onClick={removeProvider}>删除</button></span></div>{provider.localChange === undefined ? null : <div className="notice-card" data-testid="provider-local-change"><span>{provider.localChange.status === 'ignored' ? '已忽略本次本机配置变化' : '本机配置已变化'}。已有会话仍保留此 Provider；新会话默认使用当前本机配置，已保存选择优先。</span><div className="row-actions"><button type="button" className="btn small" disabled={saving} onClick={() => localChange('update')}>更新</button>{provider.localChange.status === 'ignored' ? null : <button type="button" className="btn small ghost" disabled={saving} onClick={() => localChange('ignore')}>忽略</button>}</div></div>}{editProvider ? <ProviderEditForm key={agent} provider={provider} agent={agent} saving={saving} onSave={saveProvider} /> : null}<div className="model-tree"><div className="model-tree-head"><div><strong>Model</strong><small>模型 ID、显示名称和能力属于这一层</small></div><button type="button" className="btn small" onClick={() => { setError(null); setModelDraft({ id: '', name: '' }); }}>添加 Model</button></div><div className="model-list">{models.length === 0 && modelDraft === null ? <div className="model-empty">这个 Provider 还没有模型。点击“添加 Model”。</div> : null}{models.map((model) => <ModelRow key={model.id} model={model} onEdit={() => { setError(null); setModelDraft(model); }} onDelete={() => removeModel(model.id)} />)}{modelDraft !== null ? <ModelForm draft={modelDraft} saving={saving} onChange={setModelDraft} onCancel={() => setModelDraft(null)} onSave={saveModel} /> : null}</div>{error !== null ? <div className="error-card" role="alert">{error}</div> : null}</div></div> : null}</article>;
}

function SonnetModelField({ value, disabled, onChange }: { value: string; disabled?: boolean; onChange: (value: string) => void }): React.ReactElement {
  return <label className="field"><span>Sonnet 模型 ID（可选）</span><input className="text-input" value={value} disabled={disabled} maxLength={256} placeholder="填写此 Provider 支持的 Sonnet 模型 ID" onChange={event => onChange(event.target.value)} />
    <small className="muted">原生选择 Sonnet 时使用此 ID，子 Agent 仍按官方规则选模。留空沿用原生配置；下次启动原生会话时生效。</small></label>;
}

function ProviderEditForm({ provider, agent, saving, onSave }: { provider: ProviderDto; agent: Exclude<AgentKey, 'dsh'>; saving: boolean; onSave: (patch: ProviderEdit) => void }): React.ReactElement {
  const [initial] = useState(() => ({ name: provider.name, url: endpoint(provider, agent), apiKey: '', claudeSonnetModel: provider.claudeSonnetModel ?? '' }));
  const [draft, setDraft] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const protocol = providerProtocol(agent);
  const protocolLabel = PROTOCOLS.find((item) => item.id === protocol)?.label;
  const submit = (): void => {
    const name = draft.name.trim();
    const url = draft.url.trim();
    if (name === '' || url === '') { setError(name === '' ? '请填写 Provider 名称。' : '请填写 Base URL。'); return; }
    try { const parsed = new URL(url); if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(); }
    catch { setError('Base URL 必须是有效的 http:// 或 https:// 地址。'); return; }
    setError(null);
    onSave({
      ...(name === initial.name.trim() ? {} : { name }),
      ...(url === initial.url.trim() ? {} : { endpoint: { protocol, url } }),
      ...(draft.apiKey === '' ? {} : { apiKey: draft.apiKey }),
      ...(agent !== 'claude-code' || draft.claudeSonnetModel.trim() === initial.claudeSonnetModel ? {} : { claudeSonnetModel: draft.claudeSonnetModel.trim() || null }),
    });
  };
  return <form className="provider-edit-form" onSubmit={event => { event.preventDefault(); if (!saving) submit(); }}>
    <div className="form-grid">
      <label className="field"><span>Provider 名称</span><input className="text-input" value={draft.name} disabled={saving} aria-invalid={error !== null && draft.name.trim() === ''} onChange={(event) => setDraft({ ...draft, name: event.target.value })} required /></label>
      <label className="field"><span>{protocolLabel} Base URL</span><input className="text-input" type="text" inputMode="url" value={draft.url} disabled={saving} aria-invalid={error !== null && draft.url.trim() !== ''} onChange={(event) => setDraft({ ...draft, url: event.target.value })} /></label>
      <label className="field"><span>替换 API Key（留空不修改）</span><input className="text-input" type="password" value={draft.apiKey} placeholder={provider.hasKey ? '已配置' : '未配置'} onChange={(event) => setDraft({ ...draft, apiKey: event.target.value })} /></label>
      {agent === 'claude-code' ? <SonnetModelField value={draft.claudeSonnetModel} disabled={saving} onChange={value => setDraft({ ...draft, claudeSonnetModel: value })} /> : null}
    </div>
    <div className="row-actions"><button type="submit" className="btn primary" disabled={saving}>{saving ? '保存中…' : '保存 Provider'}</button></div>
    {error !== null ? <div className="error-card" role="alert">{error}</div> : null}
  </form>;
}

function ModelRow({ model, onEdit, onDelete, readOnly = false }: { model: ModelDetail; onEdit: () => void; onDelete?: () => void; readOnly?: boolean }): React.ReactElement {
  return <div className="model-row"><span className="model-mark"><Icon name="sparkle" size={14} /></span><span className="model-row-main"><strong>{model.name}</strong><code>{model.id}</code>{model.reasoningEfforts === undefined || model.reasoningEfforts.length === 0 ? null : <small>思考：{model.reasoningEfforts.join(' · ')}</small>}</span>{readOnly ? <span className="badge off">只读</span> : <span className="model-row-actions"><button type="button" className="btn small ghost" onClick={onEdit}>编辑</button>{onDelete === undefined ? null : <button type="button" className="btn small ghost danger-text" onClick={onDelete}>删除</button>}</span>}</div>;
}

function ModelForm({ draft, saving, onChange, onCancel, onSave }: { draft: ModelDetail; saving: boolean; onChange: (draft: ModelDetail) => void; onCancel: () => void; onSave: (draft: ModelDetail) => void }): React.ReactElement {
  return <form className="model-form" onSubmit={event => { event.preventDefault(); if (!saving) onSave(draft); }}><div className="form-grid"><label className="field"><span>模型 ID / slug</span><input className="text-input" value={draft.id} disabled={saving} onChange={(event) => onChange({ ...draft, id: event.target.value })} placeholder="例如 deepseek-v4.1-flash" required /></label><label className="field"><span>显示名称</span><input className="text-input" value={draft.name} disabled={saving} onChange={(event) => onChange({ ...draft, name: event.target.value })} placeholder="例如 DeepSeek V4.1 Flash" /></label></div><ReasoningEffortPicker values={draft.reasoningEfforts ?? []} onChange={(reasoningEfforts) => onChange({ ...draft, reasoningEfforts })} disabled={saving} /><div className="row-actions"><button type="submit" className="btn primary" disabled={saving}>{saving ? '保存中…' : '保存 Model'}</button><button type="button" className="btn" disabled={saving} onClick={onCancel}>取消</button></div></form>;
}

function ReasoningEffortPicker({ values, onChange, disabled = false }: { values: string[]; onChange: (values: string[]) => void; disabled?: boolean }): React.ReactElement {
  const custom = values.filter((value) => !(REASONING_OPTIONS as readonly string[]).includes(value));
  const toggle = (value: string): void => onChange(values.includes(value) ? values.filter((item) => item !== value) : [...values, value]);
  return <fieldset className="reasoning-picker" disabled={disabled}><legend>思考强度（可选，可多选）</legend><div className="reasoning-options">{REASONING_OPTIONS.map((value) => <label key={value} className="checkbox"><input type="checkbox" checked={values.includes(value)} onChange={() => toggle(value)} />{value}</label>)}</div><label className="field"><span>自定义等级（逗号分隔）</span><input className="text-input" value={custom.join(', ')} onChange={(event) => { const next = event.target.value.split(',').map((item) => item.trim()).filter(Boolean); onChange([...values.filter((item) => (REASONING_OPTIONS as readonly string[]).includes(item)), ...next]); }} placeholder="例如 reasoning-v2" /></label></fieldset>;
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
  return <div className="model-list">{models.length === 0 ? <div className="model-empty">DSH 未返回模型。</div> : models.map((model) => <div key={model.id}><ModelRow model={model} onEdit={() => onEdit(model)} readOnly={!editable} />{editable && (provider.defaultModel.provider !== provider.providerKey || model.id !== provider.defaultModel.model) ? <button type="button" className="btn small ghost" onClick={() => onDefault(model.id)}>将 {model.id} 设为默认</button> : null}</div>)}</div>;
}

function formatCapacity(value: number): string {
  if (value >= 1_000_000) {
    const millions = value / 1_000_000;
    return `${millions >= 10 ? millions.toFixed(0) : millions.toFixed(2).replace(/\.00$/, '')}M`;
  }
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`;
  return String(value);
}

function DshHarness({ dsh, dshLink, setDshLink, dshError, setDshError, provider, onReload, onSelectProvider }: { dsh: { connected: boolean; mode: string; url: string | null; version?: string } | null; dshLink: string; setDshLink: (value: string) => void; dshError: string | null; setDshError: (value: string | null) => void; provider: DshProviderView | null; onReload: () => void; onSelectProvider: (key: string | undefined) => void }): React.ReactElement {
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
    operationLock.current = true;
    setSaving(true); setError(null);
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
    operationLock.current = true;
    setSaving(true); setError(null);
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
  return <div className="dsh-harness-stack" data-testid="harness-provider-dsh">
    <section className="panel panel-pad">
      <div className="dsh-connection-head"><div><h2>DeepSeek Harness</h2><p className="muted">官方 Provider 使用 Harness 原生能力；第三方 Provider 使用自己的模型声明。</p></div><span className={'badge ' + (dsh?.connected === true ? '' : 'warn')}>{dsh?.connected === true ? '已连接' : '未连接'}</span></div>
      {dsh?.connected !== true ? <><details><summary className="link-button">自动发现失败？手动连接</summary><div className="row-actions" style={{ marginTop: 10 }}><input aria-label="DSH 启动访问链接" className="text-input" style={{ flex: '1 1 320px', width: 'auto' }} placeholder="粘贴 DSH 启动时打印的访问链接" value={dshLink} onChange={(event) => setDshLink(event.target.value)} /><button type="button" className="btn primary" disabled={dshLink.trim() === '' || connecting} onClick={() => void connect()}>{connecting ? '连接中…' : '连接 DSH'}</button></div></details>{dshError !== null ? <div className="error-card" role="alert">{dshError}</div> : null}</> : null}
      {dsh?.url !== null && dsh?.url !== undefined ? <a className="btn" href={dsh.url} target="_blank" rel="noreferrer">打开 DSH 原版界面</a> : null}
    </section>
    {provider === null ? null : <>
      <section className="panel provider-tree-panel" aria-label="DSH Provider 设置">
        <div className="panel-head">
          <label className="field"><span>DSH Provider</span><select aria-label="DSH Provider" value={provider.providerKey} onChange={event => onSelectProvider(event.target.value === provider.defaultModel.provider ? undefined : event.target.value)}>{providerChoices.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
          {provider.writable ? <button type="button" className="btn small" onClick={() => { setShowCreate(!showCreate); if (showCreate) onReload(); }}>{showCreate ? '收起' : '新增 Provider'}</button> : null}
        </div>
        {provider.writable && showCreate ? <CreateProviderForm agent="dsh" view={provider} onReload={onReload} onSaved={key => { setShowCreate(false); onSelectProvider(key); void refreshAppData(); }} /> : null}
      </section>
    </>}
    {provider !== null ? <section className={'panel provider-tree ' + (open ? 'open' : '')}>
      <button type="button" className="provider-tree-head" onClick={() => setOpen((value) => !value)} aria-expanded={open}><Icon name={open ? 'chevronDown' : 'chevronRight'} size={15} /><span className="provider-tree-title"><strong>{String(provider.provider['displayName'] ?? provider.providerKey)}</strong><small>{String(provider.provider['baseURL'] ?? 'DSH 原生配置')}</small></span><span className={'badge ' + (provider.official ? '' : 'warn')}>{provider.official ? '官方 Provider' : '第三方 Provider'}</span></button>
      {open ? <div className="provider-tree-body"><div className="provider-facts"><span>DSH 当前 Provider · {provider.providerKey}</span><span className="provider-note">{provider.official ? '思考等级、上下文和输出上限来自 DeepSeek 官方适配器' : '思考等级、上下文和输出上限来自此 Provider 的模型声明'}</span>{editable ? <button type="button" className="btn small ghost" disabled={saving} onClick={() => { setPreview(null); if (editing) setEditing(false); else editModel({ id: provider.defaultModel.model, name: provider.defaultModel.model }); }}>{editing ? '收起编辑' : '调整第三方能力'}</button> : null}</div>
        <div className="model-tree"><div className="model-tree-head"><div><strong>Model</strong><small>当前模型能力</small></div><span className="badge off">{provider.defaultModel.provider === provider.providerKey ? provider.defaultModel.model || '未选择模型' : '此 Provider 未设为默认'}</span></div><ProviderModelRows provider={provider} editable={editable && !saving} onEdit={editModel} onDefault={setDefault} /></div>
        {editable ? <DshProviderCredentials key={`${provider.target.id}:${provider.providerKey}:${String(provider.provider['apiKeyEnv'])}`} view={provider} onReload={onReload} /> : null}
        <div className="dsh-capabilities"><div><b>思考等级</b><span>{provider.reasoningEfforts.length === 0 ? '未声明' : provider.reasoningEfforts.join(' · ')}</span></div><div><b>上下文</b><span>{provider.contextWindow === undefined ? '未声明' : formatCapacity(provider.contextWindow)}</span></div><div><b>输出上限</b><span>{provider.maxTokens === undefined ? '未声明' : formatCapacity(provider.maxTokens)}</span></div></div>
        {editing && !provider.official ? <div className="dsh-capability-editor">
          <div className="form-grid">
            <label className="field"><span>模型 ID</span><input className="text-input" value={draft.model} disabled={saving} onChange={(event) => setDraft({ ...draft, model: event.target.value })} /></label>
            <label className="field"><span>上下文长度</span><input className="text-input" inputMode="numeric" value={draft.contextWindow} disabled={saving} onChange={(event) => setDraft({ ...draft, contextWindow: event.target.value })} placeholder="1000000" /></label>
            <label className="field"><span>输出上限</span><input className="text-input" inputMode="numeric" value={draft.maxTokens} disabled={saving} onChange={(event) => setDraft({ ...draft, maxTokens: event.target.value })} placeholder="128000" /></label>
            <DshModelInputField images={draft.images} disabled={saving} onChange={images => setDraft({ ...draft, images })} />
          </div>
          <ReasoningEffortPicker disabled={saving} values={draft.efforts.split(',').map((item) => item.trim()).filter(Boolean)} onChange={(values) => setDraft({ ...draft, efforts: values.join(', ') })} />
          <div className="row-actions"><button type="button" className="btn primary" disabled={saving} onClick={save}>{saving ? '检查中…' : '查看变更'}</button></div>
        </div> : null}
        {preview !== null ? <div className="panel panel-pad" data-testid="dsh-settings-preview"><h3>{preview.kind === 'default' ? '设为默认模型' : '修改模型能力'}</h3><p>目标 Host：{preview.view.target.url}</p><p>{preview.kind === 'default' ? '修改此 Host 的新会话默认模型，当前会话继续使用已选模型。' : '保存到此 Host 的配置，原生能力声明立即更新。'}</p><table><thead><tr><th>字段</th><th>当前值</th><th>修改后</th></tr></thead><tbody>{preview.view.changes.map(change => <tr key={change.path.join('/')}><td>{change.path.join(' / ')}</td><td><pre>{JSON.stringify(change.before, null, 2) ?? '未指定'}</pre></td><td><pre>{JSON.stringify(change.after, null, 2)}</pre></td></tr>)}</tbody></table><div className="row-actions"><button type="button" className="btn primary" disabled={saving} onClick={apply}>确认保存</button><button type="button" className="btn" disabled={saving} onClick={() => setPreview(null)}>取消</button></div></div> : null}
        {error !== null ? <div className="error-card" role="alert">{error}<button type="button" className="btn small" disabled={saving} onClick={() => {
          setSaving(true);
          void api.dshProvider(provider.providerKey).then(view => {
            if (view.target.id !== provider.target.id || view.providerKey !== provider.providerKey) throw new Error('DSH Host 或 Provider 已变化，请重新选择后核对。');
            if (editBase !== null) setEditBase({ ...editBase, view });
            setPreview(null); setError(null); onReload();
          }).catch((cause: unknown) => setError(String(cause))).finally(() => setSaving(false));
        }}>刷新并重新核对</button></div> : null}
      </div> : null}
    </section> : null}
  </div>;
}

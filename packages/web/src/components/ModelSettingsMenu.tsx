import { useEffect, useState, type ReactNode } from 'react';
import type { ModelOption } from '@webdcc/protocol';
import { agentText, type ModelGroup } from '../lib/agents.js';
import { Icon } from './Icon.js';

interface Props {
  view: 'model' | 'reasoning';
  onView: (view: 'model' | 'reasoning') => void;
  agent: string;
  groups: ModelGroup[];
  options: ModelOption[];
  providerId: string | null;
  model: string;
  blocked: boolean;
  crossProviderBlocked: boolean;
  onPick: (providerId: string | null, model: string) => void;
  onReadableContinuation?: () => void;
  providerSettingsLink?: ReactNode;
  sessionPreset?: ReactNode;
  children: ReactNode;
}

export function ModelSettingsMenu(props: Props): React.ReactElement {
  const [query, setQuery] = useState('');
  const [manual, setManual] = useState<Record<string, string>>({});
  useEffect(() => { setQuery(''); setManual({}); }, [props.agent, props.providerId, props.model]);
  const label = (id: string, providerId: string | null) => (providerId === props.providerId || props.agent === 'dsh' ? props.options.find(option => option.id === id)?.label : undefined) ?? id;
  const search = query.trim().toLocaleLowerCase();
  const groups = props.groups.map(group => ({ ...group, models: group.models.filter(model =>
    `${group.title} ${model} ${label(model, group.providerId)}`.toLocaleLowerCase().includes(search)) }))
    .filter(group => group.models.length || !search && props.groups.find(original => original.key === group.key)?.models.length === 0);
  return <div className="menu up right model-settings-menu" role="menu" aria-label="模型与思考强度" data-testid="model-settings-panel">
    <div className="model-settings-tabs" role="group" aria-label="设置分类">
      <button type="button" data-menu-section className={props.view === 'model' ? 'active' : ''} aria-pressed={props.view === 'model'} onClick={() => props.onView('model')}>模型</button>
      <button type="button" data-menu-section className={props.view === 'reasoning' ? 'active' : ''} aria-pressed={props.view === 'reasoning'} onClick={() => props.onView('reasoning')}>思考强度</button>
    </div>
    {props.view === 'reasoning' ? <>
      <div className="menu-note model-current">{label(props.model, props.providerId) || '默认模型'}</div>
      <div className="model-settings-list">{props.children}</div>
    </> : <>
      <div className="model-search"><Icon name="search" size={15} /><input type="search" className="text-input" aria-label="搜索模型或 Provider" placeholder="搜索模型或 Provider" data-menu-search value={query} onChange={event => setQuery(event.target.value)} /></div>
      <div className="model-settings-list">
        {props.sessionPreset}
        {groups.map(group => <div key={group.key} role="group" aria-label={group.title}>
          <div className="menu-group-title" title={group.reason ?? group.note}>{group.title}</div>
          {group.disabled ? <div className="menu-note">{group.reason}</div> : null}
          {!group.disabled && group.models.length === 0 && group.providerId !== null ? <form className="menu-item" onSubmit={event => {
            event.preventDefault(); const value = manual[group.key]?.trim();
            if (value && !props.blocked && !(props.crossProviderBlocked && group.providerId !== props.providerId)) props.onPick(group.providerId, value);
          }}>
            <input className="text-input" placeholder="输入模型名后回车" aria-label={`${group.title} 的模型名`} data-testid="model-input" disabled={props.blocked || props.crossProviderBlocked && group.providerId !== props.providerId} value={manual[group.key] ?? ''} onChange={event => setManual({ ...manual, [group.key]: event.target.value })} />
          </form> : null}
          {!group.disabled && group.models.length === 0 && group.providerId === null ? <button type="button" role="menuitemradio" aria-checked={props.providerId === null && props.model === ''} className="menu-item" disabled={props.blocked} onClick={() => props.onPick(null, '')} data-testid="model-option" data-provider-name="" data-model="">使用 {agentText(props.agent).name} 自己的默认模型</button> : null}
          {group.models.map(model => {
            const checked = group.providerId === props.providerId && model === props.model;
            const details = group.providerId === props.providerId || props.agent === 'dsh' ? props.options.find(option => option.id === model) : undefined;
            return <button key={model} type="button" role="menuitemradio" aria-checked={checked} className="menu-item" disabled={group.disabled || props.blocked || props.crossProviderBlocked && group.providerId !== props.providerId} onClick={() => props.onPick(group.providerId, model)} data-testid="model-option" data-provider-name={group.providerId === null ? '' : group.title} data-model={model}>
              <span className="menu-item-body">{label(model, group.providerId)}{label(model, group.providerId) !== model && !model.startsWith('dsh:') ? <span className="menu-item-sub">{model}</span> : null}
                {details?.description ? <span className="menu-item-sub">{details.description}</span> : null}
                {details?.inputModalities?.includes('image') ? <span className="menu-item-sub">支持图片</span>
                  : details?.inputModalities?.length === 1 && details.inputModalities[0] === 'text' ? <span className="menu-item-sub">仅文字</span> : null}
                {details?.specialty ? <span className="menu-item-sub">{details.specialty}</span> : null}
                {details?.resolvedModel && details.resolvedModel !== model ? <span className="menu-item-sub">原生解析为 {details.resolvedModel}</span> : null}
                {details?.serviceTiers?.length ? <span className="menu-item-sub">服务档位：{details.serviceTiers.map(tier => `${tier.name}${tier.id === details.defaultServiceTier ? '（默认）' : ''}`).join('、')}</span> : null}
                {details?.availabilityMessage ? <span className="menu-item-sub">{details.availabilityMessage}</span> : null}
                {details?.supportsFastMode === true ? <span className="menu-item-sub">原生支持快速模式</span> : null}
                {details?.supportsAdaptiveThinking === true ? <span className="menu-item-sub">原生支持自适应思考</span> : null}
              </span>
              {checked ? <Icon name="check" size={15} className="check" /> : null}
            </button>;
          })}
        </div>)}
        {groups.length === 0 ? <div className="menu-note" role="status">没有匹配的模型</div> : null}
      </div>
      {props.providerSettingsLink}
      {props.onReadableContinuation ? <button type="button" role="menuitem" className="menu-item" data-testid="readable-provider-choice"
        disabled={props.blocked || props.crossProviderBlocked} onClick={props.onReadableContinuation}>
        <span className="menu-item-body">用可读历史切换 Provider<span className="menu-item-sub">新建接续对话，检查草稿后发送</span></span>
      </button> : null}
    </>}
  </div>;
}

/** Harness 展示信息，以及模型选择的共用逻辑。 */
import type { AccessModeOption, AgentMeta, MetaResponse, ProviderDto } from '@webdcc/protocol';

export const AGENT_IDS = ['dsh', 'codex', 'claude-code', 'antigravity'] as const;
export type AgentKey = (typeof AGENT_IDS)[number];

export const AGENT_TEXT: Record<AgentKey, { name: string; mark: string; strength: string; nativeLabel: string }> = {
  antigravity: {
    name: 'Antigravity',
    mark: 'AG',
    strength: '使用 Antigravity CLI 的原生登录、模型、工具和技能。',
    nativeLabel: 'Antigravity 原生配置',
  },
  dsh: {
    name: 'DeepSeek Harness',
    mark: 'DS',
    strength: '用 DSH 里你已经配好的模型、技能和子 Agent。',
    nativeLabel: 'DSH Provider',
  },
  codex: {
    name: 'Codex',
    mark: 'CX',
    strength: '从 Provider 中选择模型；每个 Provider 可维护多个模型。',
    nativeLabel: 'Codex Provider',
  },
  'claude-code': {
    name: 'Claude Code',
    mark: 'CC',
    strength: '从 Provider 中选择模型；每个 Provider 可维护多个模型。',
    nativeLabel: 'Claude Provider',
  },
};

export function agentText(agent: string): { name: string; mark: string; strength: string; nativeLabel: string } {
  return AGENT_TEXT[agent as AgentKey] ?? { name: agent, mark: '??', strength: '', nativeLabel: '原生配置' };
}

const SOURCE_LABEL: Record<string, string> = {
  manual: '手动添加',
  'codex-config': '导入自 Codex 配置',
  'claude-settings': '导入自 Claude 设置',
  'antigravity-env': '导入自 Antigravity 环境变量',
  dsh: '导入自 DSH',
  paste: '粘贴导入',
};

export function sourceLabel(source: string | undefined): string {
  return SOURCE_LABEL[source ?? 'manual'] ?? source ?? '手动添加';
}

/** 该 Agent 需要的协议（10.2）。三个 Agent 都通过 Provider + model 工作。 */
export function isCompatible(agent: string, provider: ProviderDto): boolean {
  if (agent === 'antigravity') return provider.protocols.includes('gemini-api');
  if (agent === 'codex') return provider.protocols.includes('openai-responses');
  if (agent === 'claude-code') return provider.protocols.includes('anthropic-messages');
  return false;
}

export function incompatibleReason(agent: string): string {
  if (agent === 'antigravity') return '请登录 Antigravity CLI 或配置 Gemini API Provider';
  if (agent === 'dsh') return 'DSH 当前没有可用 Provider';
  if (agent === 'codex') return '没有 OpenAI Responses 地址，Codex 用不了';
  return '没有 Anthropic 兼容地址，Claude Code 用不了';
}

export interface ModelGroup {
  key: string;
  providerId: string | null;
  title: string;
  note?: string;
  models: string[];
  disabled: boolean;
  reason?: string;
}

export interface ModelChoice {
  providerId: string | null;
  model: string;
  reasoningEffort?: string;
}

const REASONING_DEFAULT_PREFIX = 'wdcc:reasoning-default:';
const ACCESS_MODE_DEFAULT_PREFIX = 'wdcc:access-mode-default:';
const MODEL_DEFAULT_PREFIX = 'wdcc:model-default:';

function readPreference(prefix: string, agent: string): string | undefined {
  try {
    const value = window.localStorage.getItem(prefix + agent);
    return value === null || value.trim() === '' ? undefined : value;
  } catch {
    return undefined;
  }
}

function writePreference(prefix: string, agent: string, value: string | undefined): void {
  try {
    if (value === undefined) window.localStorage.removeItem(prefix + agent);
    else window.localStorage.setItem(prefix + agent, value);
  } catch {
    // Browser storage may be unavailable; the current session still works.
  }
}

/** Last user-selected reasoning level used as the next-session default. */
export function rememberedReasoning(agent: string): string | undefined {
  return readPreference(REASONING_DEFAULT_PREFIX, agent);
}

export function rememberReasoning(agent: string, effort: string | undefined): void {
  writePreference(REASONING_DEFAULT_PREFIX, agent, effort);
}

/** Last user-selected access mode used as the next-session default. */
export function rememberedAccessMode(agent: string): string | undefined {
  return readPreference(ACCESS_MODE_DEFAULT_PREFIX, agent);
}

export function rememberAccessMode(agent: string, mode: string): void {
  writePreference(ACCESS_MODE_DEFAULT_PREFIX, agent, mode);
}

export function isAccessModeSelectable(agent: string, mode: AccessModeOption, runningAsRoot = false): boolean {
  return mode.allowed !== false && mode.implemented !== false
    && !(agent === 'claude-code' && mode.id === 'bypassPermissions' && runningAsRoot);
}

export function defaultAccessMode(agent: string, modes: AccessModeOption[], override?: string, runningAsRoot = false): string | undefined {
  const preferred = override ?? rememberedAccessMode(agent);
  const available = modes.filter(mode => isAccessModeSelectable(agent, mode, runningAsRoot));
  return available.find(mode => mode.id === preferred)?.id ?? available[0]?.id;
}

interface ModelPreference {
  providerId: string | null;
  model: string;
}

/** Last user-selected model/provider used as the next-session default. */
export function rememberedModel(agent: string): ModelPreference | undefined {
  try {
    const raw = window.localStorage.getItem(MODEL_DEFAULT_PREFIX + agent);
    if (raw === null) return undefined;
    const value = JSON.parse(raw) as { providerId?: unknown; model?: unknown };
    if ((typeof value.providerId !== 'string' && value.providerId !== null) || typeof value.model !== 'string' || value.model.trim() === '') return undefined;
    return { providerId: value.providerId, model: value.model };
  } catch {
    return undefined;
  }
}

export function rememberModel(agent: string, providerId: string | null, model: string): void {
  try {
    if (model.trim() === '') { window.localStorage.removeItem(MODEL_DEFAULT_PREFIX + agent); return; }
    window.localStorage.setItem(MODEL_DEFAULT_PREFIX + agent, JSON.stringify({ providerId, model } satisfies ModelPreference));
  } catch {
    // Browser storage may be unavailable; the current session still works.
  }
}

export function modelGroups(agent: string, meta: AgentMeta | undefined, providers: ProviderDto[]): ModelGroup[] {
  const groups: ModelGroup[] = [];
  if (agent === 'antigravity') {
    groups.push({ key: 'antigravity-native', providerId: null, title: 'Antigravity 原生配置', models: (meta?.models ?? []).map(model => model.id), disabled: meta?.auth !== 'ok', note: '使用官方 CLI 登录和模型目录',
      ...(meta?.auth === 'ok' ? {} : { reason: '原生登录尚未配置，可选择下方的 Gemini API Provider' }) });
  }
  if (agent === 'dsh') {
    groups.push({ key: 'dsh-provider', providerId: null, title: 'DSH Provider', models: (meta?.models ?? []).map((model) => model.id), disabled: false, note: '模型由 DSH Provider 提供' });
  }
  for (const provider of providers) {
    const compatible = isCompatible(agent, provider);
    if (!compatible) continue;
    const notes: string[] = [sourceLabel(provider.source)];
    if (provider.localChange?.status === 'changed') notes.push('本机配置已变化；此选项保留原配置');
    if (provider.note !== undefined) notes.push(provider.note);
    if (agent === 'codex' && compatible && provider.codexCatalogPath === undefined && !provider.models.some((model) => model.startsWith('gpt-'))) {
      notes.push('需要模型目录，否则工具可能不可用');
    }
    groups.push({
      key: provider.id,
      providerId: provider.id,
      title: provider.name,
      note: notes.join(' · '),
      models: [...new Set([...provider.models, ...(provider.nativeDefaults?.[agent] === undefined && provider.nativeDefaultModel === undefined ? [] : [provider.nativeDefaults?.[agent] ?? provider.nativeDefaultModel!])])],
      disabled: agent === 'antigravity' && !provider.hasKey,
      ...(agent === 'antigravity' && !provider.hasKey ? { reason: '请先配置 Gemini API Key' } : {}),
    });
  }
  return groups;
}

/** 默认选择第一个可用 Provider；Provider 是 Agent 选择模型的唯一来源。 */
export function defaultChoice(agent: string, meta: AgentMeta | undefined, providers: ProviderDto[]): ModelChoice {
  const storedModel = rememberedModel(agent);
  const rememberedReasoningLevel = rememberedReasoning(agent);
  const withDefaultReasoning = agent === 'claude-code' ? { reasoningEffort: rememberedReasoningLevel ?? 'medium' }
    : agent === 'codex' && rememberedReasoningLevel !== undefined ? { reasoningEffort: rememberedReasoningLevel } : {};
  if (agent === 'dsh' || agent === 'antigravity') {
    if (agent === 'antigravity') {
      const available = providers.filter(item => item.hasKey && isCompatible(agent, item));
      const chosen = available.find(item => item.id === storedModel?.providerId) ?? (meta?.auth === 'ok' ? undefined : available[0]);
      if (chosen) return { providerId: chosen.id, model: chosen.id === storedModel?.providerId && chosen.models.includes(storedModel.model) ? storedModel.model : chosen.models[0] ?? '' };
    }
    const models = (meta?.models ?? []).map((model) => model.id);
    let model = meta?.models?.find(model => model.isDefault)?.id ?? models[0] ?? '';
    if (storedModel !== undefined && storedModel.providerId === null && models.includes(storedModel.model)) model = storedModel.model;
    const declared = meta?.models?.find(option => option.id === model)?.reasoningEfforts ?? [];
    const reasoning = rememberedReasoningLevel !== undefined && declared.includes(rememberedReasoningLevel)
      ? { reasoningEffort: rememberedReasoningLevel } : {};
    return { providerId: null, model, ...reasoning };
  }
  const sameSource = agent === 'codex' ? 'codex-config' : agent === 'claude-code' ? 'claude-settings' : '';
  const compatible = providers.filter((provider) => isCompatible(agent, provider));
  const storedModelId = storedModel?.model;
  const rememberedProvider = storedModelId === undefined ? undefined : compatible.find((provider) => provider.id === storedModel?.providerId && provider.models.includes(storedModelId));
  if (rememberedProvider !== undefined && storedModelId !== undefined) return { providerId: rememberedProvider.id, model: storedModelId, ...withDefaultReasoning };
  const nativeDefault = compatible.find(provider => provider.nativeDefaults?.[agent] !== undefined) ?? compatible.find(provider => provider.nativeDefault === true && provider.source === sameSource);
  if (nativeDefault !== undefined) return { providerId: nativeDefault.id, model: nativeDefault.nativeDefaults?.[agent] ?? nativeDefault.nativeDefaultModel ?? nativeDefault.models[0] ?? '', ...withDefaultReasoning };
  const preferred =
    compatible.find((provider) => provider.source === sameSource && provider.models.length > 0) ?? compatible.find((provider) => provider.models.length > 0);
  if (preferred !== undefined) return { providerId: preferred.id, model: preferred.models[0] ?? '', ...withDefaultReasoning };
  return { providerId: null, model: agent === 'dsh' ? (meta?.models?.[0]?.id ?? '') : '', ...withDefaultReasoning };
}

export function agentStatusLine(agent: string, meta: MetaResponse | null, providers: ProviderDto[], dsh?: { connected: boolean; mode: string; url: string | null } | null): string {
  const info = meta?.agents[agent];
  if (info === undefined) return '这个 Agent 没有启用';
  if (!info.installed) return info.notes?.[0] ?? '服务器上没有安装';
  if (info.compatible === false) return `版本不兼容：${info.version ?? '未知'}（支持 ${info.supportedVersions?.join('、') ?? info.pinnedVersion}）`;
  if (agent === 'dsh' && dsh !== undefined && dsh !== null) {
    if (dsh.mode === 'attach') return dsh.connected ? `已连接本机 DSH · ${hostOf(dsh.url)}` : '还没有连接 DSH';
    if (!dsh.connected) return 'DSH 未运行';
    const selected = defaultChoice(agent, info, providers);
    const model = info.models?.find(item => item.id === selected.model);
    return model ? 'DSH Provider · ' + (model.label || model.id) : 'DSH Provider';
  }
  const choice = defaultChoice(agent, info, providers);
  if (agent === 'antigravity' && info.auth !== 'ok' && choice.providerId === null) return info.notes?.[0] ?? '请先在服务器登录 Antigravity CLI';
  const provider = providers.find((item) => item.id === choice.providerId);
  const who = provider === undefined ? agentText(agent).nativeLabel : provider.name;
  return choice.model === '' ? who : `${who} · ${choice.model}`;
}

function hostOf(url: string | null): string {
  if (url === null) return '';
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function agentAvailable(agent: string, meta: MetaResponse | null, providers: ProviderDto[] = []): boolean {
  const info = meta?.agents[agent];
  return info !== undefined && info.installed !== false && info.compatible !== false && (agent !== 'antigravity' || info.auth === 'ok'
    || providers.some(provider => provider.hasKey && isCompatible(agent, provider)));
}

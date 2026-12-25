import { randomUuid } from '../lib/uuid.js';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import type { AccessModeOption, CodexInputModeCatalog, InputContent, ModelOption, ProviderDto, SlashCommand, SlashControlRequest, NativeActionResponse } from '@webdcc/protocol';
import { parseSlashInput, slashCommandFor } from '@webdcc/protocol';
import { object as nativeObject, useClaudeTaskControls } from '../lib/claude-task-controls.js';
import { api } from '../lib/api.js';
import { useStoreVersion } from '../lib/hooks.js';
import { store } from '../lib/store.js';
import { useProviderSwitch } from '../lib/provider-switch.js';
import { useComposerHeight } from '../lib/use-composer-height.js';
import { useSessionSetting } from '../lib/use-session-setting.js';
import { useMenuNavigation } from '../lib/use-menu-navigation.js';
import { ModelSettingsMenu } from './ModelSettingsMenu.js';
import { ReadableContinuationDialog } from './EncryptedHistoryRecovery.js';
import { AGENT_IDS, agentAvailable, agentText, isAccessModeSelectable, rememberAccessMode, rememberModel, rememberReasoning, modelGroups, type ModelChoice } from '../lib/agents.js';
import { useAppData } from '../lib/appData.js';
import { SessionTokenCount } from './SessionTokenCount.js';
import { sessionStats } from '../lib/session-stats.js';
import { AgentMark } from './AgentMark.js';
import { ContinueAfterLoss } from './ContinueAfterLoss.js';
import { Icon } from './Icon.js';
import { InputPreparationStore } from '../lib/input-preparation-store.js';
import { DraftConflictError, DraftController } from '../lib/draft-controller.js';
import { UploadController, type UploadKind } from '../lib/upload-controller.js';
import { ComposerInputController, shouldSubmitComposerEnter, shouldStepPromptHistory, stepPromptHistory, type ComposerInputCapabilities, type ComposerIntent, type PreparedPart, type PromptHistoryState } from '../lib/composer-input-controller.js';
import { SyncedInputDraftStore } from '../lib/synced-input-draft-store.js';
import { AttachmentPreview } from './InputAttachments.js';
import { SlashControl } from './SlashControl.js';
import { beforeAppUpdate } from '../lib/app-update.js';
import { awaitsQuestionAnswer, latestQuestions } from '../lib/question-navigation.js';

type ComposerMode =
  | {
      kind: 'session';
      sessionId: string;
      /** "在所选 Agent 中继续…" */
      onContinueIn: (agent: string) => void;
    }
  | {
      kind: 'new';
      sessionPreset?: React.ReactNode;
      agent: string;
      onAgentChange: (agent: string) => void;
      choice: ModelChoice;
      onChoice: (choice: ModelChoice) => void;
      accessMode: string | undefined;
      unavailableWorkspace?: string;
      onAccessMode: (mode: string) => void;
      onSubmit: (text: string, contentParts: InputContent) => Promise<{ commandId: string }>;
    };

interface ComposerProps {
  mode: ComposerMode;
  workspaceId: string;
  initialText?: string;
}

interface MentionState {
  open: boolean;
  query: string;
  start: number;
}

type MenuName = 'harness' | 'mode' | 'model' | 'reasoning' | 'work' | 'attach' | 'skill' | null;
const CLAUDE_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

function matchesDshRoute(id: string, provider: string, model: string): boolean {
  if (!id.startsWith('dsh:')) return id === model;
  try {
    const bytes = Uint8Array.from(atob(id.slice(4).replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
    const route: unknown = JSON.parse(new TextDecoder().decode(bytes));
    return Array.isArray(route) && route.length === 2 && route[0] === provider && route[1] === model;
  } catch { return false; }
}

function isIntentionalAbort(cause: unknown): boolean {
  return typeof cause === 'object' && cause !== null && 'name' in cause
    && (cause as { name?: unknown }).name === 'AbortError';
}

export function Composer({ mode, workspaceId, initialText }: ComposerProps): React.ReactElement {
  useStoreVersion();
  const { meta, providers } = useAppData();
  const isSession = mode.kind === 'session';
  const sessionId = mode.kind === 'session' ? mode.sessionId : null;
  const session = sessionId === null ? undefined : store.getSession(sessionId);
  const agent = mode.kind === 'session' ? (session?.agent ?? 'dsh') : mode.agent;
  const claudeSnapshot = useClaudeTaskControls(sessionId, agent === 'claude-code');
  const perTaskStop = nativeObject(nativeObject(claudeSnapshot?.state)['controls'])['perTaskStopAffordance'];
  const stopTitle = agent !== 'claude-code' ? '强制打断' : perTaskStop === true ? '停止当前轮次；后台任务请在任务条中单独停止'
    : perTaskStop === false ? '停止当前轮次和此会话的后台任务' : '停止当前轮次；后台任务影响范围待确认';
  const agentMeta = meta?.agents[agent];
  const currentProviderId = mode.kind === 'session' ? (session?.providerId ?? null) : mode.choice.providerId;
  const providerSwitch = useProviderSwitch(sessionId);
  const setting = useSessionSetting(sessionId);

  const [text, setText] = useState(initialText ?? '');
  const [openedQuestionContext, setOpenedQuestionContext] = useState<string>();
  const [composing, setComposing] = useState(false);
  const compositionEndedAt = useRef<number | undefined>(undefined);
  const capabilitiesRef = useRef<ComposerInputCapabilities>({ contentTypes: ['text', 'image', 'file'], intents: ['send'], running: false });
  const [controls] = useState(() => {
    const backend = new InputPreparationStore<PreparedPart>();
    const uploads = new UploadController({ store: backend, scopeSession: id => id.startsWith('new:') ? undefined : id });
    const synced = new SyncedInputDraftStore(backend, uploads, id => store.getDraft(id));
    let recovery: Storage | undefined;
    try { recovery = window.sessionStorage; }
    catch (cause) { console.warn('无法使用标签页存储，离开页面时无法暂存未写入的草稿', cause); }
    const drafts = new DraftController(synced, recovery);
    return { backend, uploads, drafts, synced, input: new ComposerInputController(drafts, uploads, () => capabilitiesRef.current) };
  });
  const [preparationVersion, setPreparationVersion] = useState(0);
  const [selecting, setSelecting] = useState(false);
  const [referencing, setReferencing] = useState(false);
  const autoReferenceAttempts = useRef(new Set<string>());
  const [draggingFiles, setDraggingFiles] = useState(false);
  const dragDepth = useRef(0);
  const promptHistory = useRef<PromptHistoryState>({ index: -1, draftBeforeHistory: '' });
  const imeComposing = useRef(false);
  const [mention, setMention] = useState<MentionState>({ open: false, query: '', start: 0 });
  const replyRequest = useRef(0);
  const [files, setFiles] = useState<{ name: string; path: string }[]>([]);
  const mentionRequestGeneration = useRef(0);
  const [menu, setMenu] = useState<MenuName>(null);
  const [workspaceModes, setWorkspaceModes] = useState<{ key: string; modes: AccessModeOption[] }>();
  const modeScope = `${workspaceId}:${agent}`;
  useEffect(() => {
    if (menu !== 'mode' || workspaceId === '') return;
    let active = true;
    setWorkspaceModes(undefined);
    void api.workspaceAccessModes(workspaceId, agent).then(result => {
      if (active) setWorkspaceModes({ key: modeScope, modes: result.modes });
    }).catch(() => {
      if (active) setWorkspaceModes({ key: modeScope, modes: (agentMeta?.accessModes ?? []).map(option => ({ ...option,
        ...(option.id === 'inherit' ? {} : { allowed: false, reason: '当前工作区原生权限目录不可读，请重新打开菜单' }) })) });
    });
    return () => { active = false; };
  }, [menu, workspaceId, agent, modeScope, agentMeta]);
  const [readableSessionId, setReadableSessionId] = useState<string>();
  const [sessionModels, setSessionModels] = useState<string[]>([]);
  const [skills, setSkills] = useState<{ skillId: string; name: string; description: string; enabled: boolean }[]>([]);
  const [skillStatus, setSkillStatus] = useState('');
  const [skillSource, setSkillSource] = useState<string>();
  const skillContext = `${agent}:${workspaceId}:${sessionId ?? 'new'}`;
  const [modelCatalog, setModelCatalog] = useState<{ agent: string; providerId: string | null; options: ModelOption[] }>();
  const catalogReady = modelCatalog?.agent === agent && modelCatalog.providerId === currentProviderId;
  const modelOptions = catalogReady ? modelCatalog.options : [];
  const [inputModes, setInputModes] = useState<CodexInputModeCatalog>({ modes: [], observedMode: null });
  const [modeCatalogRevision, setModeCatalogRevision] = useState(0);
  const [slashOpen, setSlashOpen] = useState(false);
  useEffect(() => {
    if (menu === null) return;
    setSlashOpen(false); setMention({ open: false, query: '', start: 0 });
  }, [menu]);
  const [slashCommands, setSlashCommands] = useState<SlashCommand[]>([]);
  const [slashReason, setSlashReason] = useState('');
  const [slashCatalogRevision, setSlashCatalogRevision] = useState(0);
  const [slashRequest, setSlashRequest] = useState<SlashControlRequest>();
  const [slashResponse, setSlashResponse] = useState<NativeActionResponse>();
  const slashDraftTokens = useRef(new Map<string, NonNullable<ReturnType<typeof controls.drafts.token>>>());
  const [slashStatus, setSlashStatus] = useState<'idle' | 'loading' | 'ready' | 'unavailable' | 'error'>('idle');
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [dshReasoningObservation, setDshReasoningObservation] = useState<{ effort?: string; provider?: string; model?: string; confirmed: boolean }>({ confirmed: false });
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [recallFocus, setRecallFocus] = useState<string>();
  const imageInputRef = useRef<HTMLInputElement>(null);
  const attachInputRef = useRef<HTMLInputElement>(null);
  const audioInputRef = useRef<HTMLInputElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const inputs = [imageInputRef.current, attachInputRef.current, audioInputRef.current].filter((input): input is HTMLInputElement => input !== null);
    const restoreFocus = (): void => textareaRef.current?.focus();
    for (const input of inputs) input.addEventListener('cancel', restoreFocus);
    return () => { for (const input of inputs) input.removeEventListener('cancel', restoreFocus); };
  }, []);
  const closeMenu = useMenuNavigation(barRef, menu, setMenu);
  const popupVisible = menu !== null || slashOpen || mention.open;
  useLayoutEffect(() => {
    const bar = barRef.current;
    if (bar === null || !popupVisible) return;
    const position = (): void => {
      const top = bar.getBoundingClientRect().top;
      bar.style.setProperty('--composer-menu-bottom', `${Math.max(12, Math.min(innerHeight - 96, innerHeight - top + 8))}px`);
    };
    position(); window.addEventListener('resize', position); window.addEventListener('scroll', position, true);
    const observer = new ResizeObserver(position); observer.observe(bar);
    return () => { observer.disconnect(); window.removeEventListener('resize', position); window.removeEventListener('scroll', position, true); };
  }, [popupVisible]);

  // 草稿：会话里的输入框跟着会话走（换设备也在）
  useEffect(() => {
    const changed = (): void => {
      if (promptHistory.current.index < 0) setText(controls.drafts.snapshot()?.text ?? '');
      setPreparationVersion(value => value + 1);
    };
    const offDrafts = controls.drafts.subscribe(changed);
    const offUploads = controls.uploads.subscribe(task => { changed(); void controls.synced.sync(task.sessionId); });
    const offSync = controls.synced.subscribe(changed);
    const checkpoint = (): void => {
      try { controls.drafts.checkpoint(); }
      catch (cause) { console.error('离开页面时暂存草稿失败', cause); }
    };
    window.addEventListener('pagehide', checkpoint);
    return () => { window.removeEventListener('pagehide', checkpoint); offDrafts(); offUploads(); offSync(); };
  }, [controls]);
  const draftSessionId = sessionId ?? `new:${workspaceId}`;
  useComposerHeight(textareaRef, text, draftSessionId);
  const requestedWorkMode = controls.drafts.snapshot()?.contentParts.collaborationMode;
  const workModeLabel = requestedWorkMode === 'plan' ? '先做计划' : requestedWorkMode === 'default' ? '直接执行'
    : inputModes.observedMode === 'plan' ? '先做计划' : inputModes.observedMode === 'default' ? '直接执行' : '执行方式';
  useEffect(() => () => { replyRequest.current++; }, [draftSessionId]);
  useEffect(() => { if (!mention.open) replyRequest.current++; }, [mention.open]);
  const pendingSlashControl = sessionId === null ? undefined : store.getSlashControlRequest(sessionId);
  useEffect(() => { setSlashRequest(pendingSlashControl?.request); setSlashResponse(pendingSlashControl?.response); }, [sessionId, pendingSlashControl?.request.commandId]);
  useEffect(() => {
    if (sessionId === null || pendingSlashControl) return;
    let active = true;
    let commandId: string | null = null;
    try { commandId = sessionStorage.getItem(`slash-action:${sessionId}`); } catch { /* Server result still persists. */ }
    if (commandId) void api.slashControlResult(sessionId, commandId).then(response => {
      if (!active) return;
      setSlashResponse(response); setSlashRequest({ commandId: response.receipt.commandId, line: '', revision: '' });
    }).catch(() => undefined);
    return () => { active = false; };
  }, [sessionId]);
  useEffect(() => {
    let active = true;
    setInputModes({ modes: [], observedMode: null });
    if (agent !== 'codex') return;
    void api.inputModes(sessionId ?? undefined).then(result => { if (active) setInputModes(result); })
      .catch(() => { if (active) setInputModes({ modes: [], observedMode: null, reason: '暂时无法读取原生工作方式' }); });
    return () => { active = false; };
  }, [agent, sessionId, session?.status, modeCatalogRevision]);
  useEffect(() => {
    let active = true;
    setDshReasoningObservation({ confirmed: false });
    if (agent !== 'dsh' || sessionId === null) return;
    void api.nativeControls(sessionId).then(snapshot => {
      const state = snapshot.state as { selected?: { provider?: unknown; model?: unknown; reasoningEffort?: unknown } } | undefined;
      const effort = state?.selected?.reasoningEffort;
      if (active) setDshReasoningObservation({ ...(typeof effort === 'string' ? { effort } : {}), confirmed: typeof effort === 'string',
        ...(typeof state?.selected?.provider === 'string' ? { provider: state.selected.provider } : {}), ...(typeof state?.selected?.model === 'string' ? { model: state.selected.model } : {}) });
    }).catch(() => { if (active) setDshReasoningObservation({ confirmed: false }); });
    return () => { active = false; };
  }, [agent, sessionId, session?.model, session?.reasoningEffort, session?.updatedAt]);
  useEffect(() => {
    setText(initialText ?? ''); promptHistory.current = { index: -1, draftBeforeHistory: '' }; dragDepth.current = 0; setDraggingFiles(false);
    setError(null); setMenu(null); setReadableSessionId(undefined); setMention({ open: false, query: '', start: 0 });
    void controls.drafts.open(draftSessionId, initialText === undefined ? undefined : { text: initialText }).catch(cause => setError(String(cause)));
    void controls.uploads.restore(draftSessionId).catch(cause => setError(String(cause)));
  }, [draftSessionId, controls, initialText]);
  useEffect(() => {
    if (sessionId === null) return;
    return store.bindDraftAppender(sessionId, async appended => {
      const current = controls.drafts.snapshot();
      if (current?.sessionId !== sessionId || controls.drafts.loading() || controls.input.busy()) throw new Error('输入框正在恢复或处理消息，请稍后重试');
      if (current.contentParts.parts.some(part => part.type === 'text' && part.elements?.length)) throw new Error('当前草稿包含原生文字元素，请先处理草稿再带入记录');
      controls.drafts.update(current.text === '' ? appended : `${current.text}\n${appended}`);
      await controls.drafts.flush(sessionId);
      await controls.synced.sync(sessionId);
      const error = controls.synced.state(sessionId)?.error;
      if (error !== undefined) throw new Error(error);
    });
  }, [sessionId, controls]);
  useEffect(() => {
    if (sessionId === null) return;
    return store.bindDraftRecall(sessionId, async recall => {
      const token = controls.drafts.token();
      if (token?.sessionId !== sessionId || controls.drafts.loading() || controls.input.busy()) throw new Error('输入框正在恢复或处理消息，请稍后重试');
      await controls.drafts.flush(sessionId);
      if (!controls.drafts.accepts(token)) throw new Error('会话已切换，请重新选择排队消息');
      await controls.drafts.replaceFromRemote(async (id, revision) => {
        await controls.synced.sync(id);
        const sync = controls.synced.state(id);
        if (sync?.error !== undefined) throw new Error(sync.error);
        if (revision !== 0 && sync?.syncedRevision !== revision) throw new Error('草稿正在同步，请稍后再修改排队消息');
        // The server merges once per command ID. A lost response can be
        // retried with the same ID before reading back the merged draft.
        try { await recall(); }
        catch (cause) {
          if (!(cause instanceof TypeError)) throw cause;
          await recall();
        }
        const restored = await controls.synced.useRemote(id, revision);
        // Leave history preview before replaceFromRemote notifies the textarea.
        if (controls.drafts.accepts(token)) promptHistory.current = { index: -1, draftBeforeHistory: '' };
        return restored;
      });
      if (controls.drafts.accepts(token)) setRecallFocus(sessionId);
    });
  }, [sessionId, controls]);
  const draftLoading = controls.drafts.loading();
  useLayoutEffect(() => {
    if (recallFocus === undefined || recallFocus !== sessionId || draftLoading) return;
    textareaRef.current?.focus();
    setRecallFocus(undefined);
  }, [recallFocus, sessionId, draftLoading]);
  useEffect(() => {
    if (sessionId === null) return;
    return store.bindDraftRecovery(sessionId, input => {
      const current = controls.drafts.snapshot();
      if (current?.sessionId !== sessionId || controls.drafts.loading() || controls.input.busy()) return false;
      const selected = input.contentParts ?? { version: 1 as const, parts: [
        ...(input.text === '' ? [] : [{ type: 'text' as const, text: input.text }]),
        ...(input.images ?? []).map(fileId => ({ type: 'image' as const, fileId })),
      ] };
      if (current.text === '' && current.contentParts.parts.length === 0) controls.drafts.update(input.text, selected);
      else {
        const nextText = current.text === '' ? input.text : `${current.text}\n${input.text}`;
        controls.drafts.update(nextText, { ...current.contentParts, version: 1, parts: [{ type: 'text', text: nextText }, ...current.contentParts.parts.filter(part => part.type !== 'text'), ...selected.parts.filter(part => part.type !== 'text')] });
      }
      return true;
    });
  }, [sessionId, controls]);

  useEffect(() => {
    const generation = ++mentionRequestGeneration.current;
    const controller = new AbortController();
    setFiles([]);
    if (!mention.open || workspaceId === '') return () => controller.abort();
    void api
      .fs(workspaceId, '', controller.signal)
      .then((result) => {
        if (controller.signal.aborted || generation !== mentionRequestGeneration.current || !mention.open) return;
        if ('entries' in result) setFiles(result.entries.filter((entry) => entry.type === 'file').map((entry) => ({ name: entry.name, path: entry.path })));
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted || generation !== mentionRequestGeneration.current || isIntentionalAbort(cause)) return;
        setFiles([]);
        setError(cause instanceof Error ? cause.message : String(cause));
      });
    return () => controller.abort();
  }, [mention.open, workspaceId, sessionId]);

  // 会话里：同一 Provider 下可以换模型
  useEffect(() => {
    let active = true;
    setModelCatalog(undefined);
    setSessionModels([]);
    void api
      .modelOptions(agent, currentProviderId)
      .then(options => { if (active) setModelCatalog({ agent, providerId: currentProviderId, options }); })
      .catch(() => { if (active) setModelCatalog({ agent, providerId: currentProviderId, options: [] }); });
    if (session !== undefined) void api.models(session.agent, session.providerId ?? null).then(models => { if (active) setSessionModels(models); }).catch(() => { if (active) setSessionModels([]); });
    return () => { active = false; };
  }, [agent, currentProviderId, sessionId]);

  useEffect(() => {
    if (!slashOpen) return;
    let active = true;
    setSlashCommands([]); setSlashReason('');
    setSlashStatus('loading');
    const read = sessionId === null ? api.previewSlashCommands(agent, workspaceId || undefined) : api.slashCommands(sessionId);
    void read
      .then((result) => {
        if (!active) return;
        setSlashCommands(result.commands);
        setSlashStatus(result.status === 'error' ? 'error' : 'ready'); setSlashReason(result.reason ?? '');
      })
      .catch(() => {
        if (!active) return;
        setSlashCommands([]);
        setSlashStatus('error'); setSlashReason('原生指令目录请求失败，请重新读取');
      });
    return () => { active = false; };
  }, [slashOpen, sessionId, agent, workspaceId, slashCatalogRevision]);
  useEffect(() => {
    if (menu !== 'skill' || agent !== 'codex') return;
    let active = true; setSkills([]); setSkillSource(undefined); setSkillStatus('正在读取原生技能目录');
    void api.inputSkills(agent, workspaceId, sessionId ?? undefined).then(catalog => {
      if (catalog.agent !== agent || catalog.workspaceId !== workspaceId || catalog.sessionId !== (sessionId ?? undefined)) throw new Error('技能目录的会话或工作区不匹配');
      if (catalog.status === 'error' || catalog.status === 'unavailable') throw new Error(catalog.reason ?? '原生技能目录当前不可用');
      if (active) { setSkills([...new Map(catalog.skills.map(skill => [skill.skillId, skill])).values()]); setSkillSource(skillContext); setSkillStatus(catalog.skills.length === 0 ? '当前原生目录没有可用技能' : ''); }
    }).catch(cause => { if (active) setSkillStatus(cause instanceof Error ? cause.message : String(cause)); });
    return () => { active = false; };
  }, [menu, sessionId, agent, workspaceId, skillContext]);

  // 点菜单外面关闭菜单
  useEffect(() => {
    if (menu === null) return;
    const onDown = (event: MouseEvent): void => {
      if (barRef.current !== null && !barRef.current.contains(event.target as Node)) setMenu(null);
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') closeMenu();
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [menu]);

  const running = session?.status === 'running' || session?.status === 'waiting';
  const uncertainTurn = sessionId !== null && !running && agent === 'antigravity' ? store.uncertainInput(sessionId) : undefined;
  const stopTurnId = !running || sessionId === null ? undefined : store.getTurns(sessionId, false).findLast(turn =>
    turn.pending === undefined && turn.observation !== 'lost' && ['starting', 'running', 'waiting'].includes(turn.state))?.turnId;
  const stopError = sessionId === null ? undefined : store.interruptError(sessionId);
  const accessModes = workspaceModes?.key === modeScope ? workspaceModes.modes : (agentMeta?.accessModes ?? []).map(option =>
    agent === 'claude-code' && menu === 'mode' && option.id !== 'inherit' ? { ...option, allowed: false, reason: '正在读取当前工作区权限限制' } : option);
  const rootBlocked = meta?.runningAsRoot === true && agent === 'claude-code';
  const accessModeId = mode.kind === 'session' ? (session?.permissions?.phase === 'failed' ? session.permissions.effective ?? session.accessMode : session?.accessMode) : mode.accessMode;
  const currentMode = accessModes.find((item) => item.id === accessModeId)
    ?? (mode.kind === 'new' ? accessModes.find(item => isAccessModeSelectable(agent, item, meta?.runningAsRoot)) : accessModes[0]);
  const permissions = mode.kind === 'session' ? session?.permissions : undefined;
  const effectiveMode = accessModes.find(item => item.id === permissions?.effective || item.id.replace(/^:/, '') === permissions?.effective?.replace(/^:/, ''));
  const accessLabel = mode.kind === 'session' && session === undefined ? '正在读取权限' : permissions?.phase === 'pending'
    ? `${currentMode?.label ?? '沿用原生权限'} · 下轮生效`
    : effectiveMode?.label ?? (permissions?.effective === 'custom' ? '自定义权限' : permissions?.effective) ?? currentMode?.label ?? '沿用原生权限';

  const providerOf = (id: string | null | undefined): ProviderDto | undefined => providers.find((provider) => provider.id === id);
  const currentModel = mode.kind === 'session' ? (session?.model ?? '') : mode.choice.model;
  const selectedModel = modelOptions.find(option => option.id === currentModel) ?? (currentModel === '' ? modelOptions.find(option => option.isDefault) : undefined);
  const imageRequiresModelChange = agent !== 'claude-code' && selectedModel?.inputModalities !== undefined && !selectedModel.inputModalities.includes('image');
  useEffect(() => {
    if (agent !== 'codex' || mode.kind !== 'new' || !catalogReady || mode.choice.reasoningEffort === undefined) return;
    if (selectedModel?.reasoningEfforts?.includes(mode.choice.reasoningEffort) === true) return;
    const { reasoningEffort: _effort, ...choice } = mode.choice;
    mode.onChoice(choice);
  }, [agent, mode, catalogReady, selectedModel]);
  // Claude's SDK accepts image content blocks; supportedModels does not expose
  // modalities. Actual Provider/model support remains the native result.
  capabilitiesRef.current = { contentTypes: agent === 'codex' ? ['text', 'image', 'audio', 'skill'] : agent === 'antigravity' ? ['text', 'image', 'audio', 'file'] : ['text', 'image', 'file'], inputModalities: agent === 'claude-code' ? ['text', 'image'] : selectedModel?.inputModalities ?? (agent === 'antigravity' ? ['text', 'image', 'audio'] : undefined),
    workspaceFileReferences: agent === 'codex', collaborationModes: agent === 'codex' ? inputModes.modes.map(mode => mode.id) : [],
    intents: running ? agent === 'codex' || agent === 'dsh' ? ['queue', 'steer'] : ['queue'] : ['send'], running,
    ...(mode.kind === 'new' && (workspaceId === '' || mode.unavailableWorkspace !== undefined) ? { unavailableReason: mode.unavailableWorkspace ?? '请先选择工作区' } : {}) };
  const attachmentParts = (controls.drafts.snapshot()?.sessionId === draftSessionId ? controls.drafts.snapshot()?.contentParts.parts ?? [] : []).filter(part => part.type !== 'text');
  const uploadTasks = controls.uploads.list(draftSessionId);
  const uploading = selecting || referencing || attachmentParts.some(part => part.uploadTaskId !== undefined && ['queued', 'uploading', 'completing'].includes(controls.uploads.get(part.uploadTaskId)?.state ?? 'queued'));
  const updateBlocked = useRef(false);
  updateBlocked.current = uploading || busy || setting.busy || providerSwitch.blocked;
  useEffect(() => beforeAppUpdate(async () => {
    for (;;) {
      if (updateBlocked.current || controls.input.busy() || controls.drafts.loading()) throw new Error('附件或消息正在处理，请稍后更新');
      const token = controls.drafts.token();
      await controls.drafts.flush();
      if (!token || !controls.drafts.accepts(token)) throw new Error('草稿已切换，请重新更新');
      // Typing can continue while an IndexedDB write is pending. Drain the
      // newest revision before navigating, and recheck active preparation.
      if (controls.drafts.token()?.revision === token.revision) {
        if (updateBlocked.current || controls.input.busy() || controls.drafts.loading()) throw new Error('附件或消息正在处理，请稍后更新');
        return;
      }
    }
  }), [controls]);
  const currentReasoning = agent === 'dsh' && mode.kind === 'session'
    ? dshReasoningObservation.confirmed ? dshReasoningObservation.effort! : session?.reasoningEffort ?? '沿用原生'
    : (agent === 'dsh' || agent === 'codex' || agent === 'antigravity') && mode.kind === 'new' ? mode.choice.reasoningEffort ?? `沿用原生${selectedModel?.defaultReasoningEffort === undefined ? '' : `（默认 ${selectedModel.defaultReasoningEffort}）`}`
    : mode.kind === 'session' ? session?.reasoningEffort ?? '沿用原生' : (mode.choice.reasoningEffort ?? 'medium');
  const dshReasoningModel = mode.kind === 'session' && dshReasoningObservation.provider !== undefined && dshReasoningObservation.model !== undefined
    ? modelOptions.find(option => matchesDshRoute(option.id, dshReasoningObservation.provider!, dshReasoningObservation.model!)) : selectedModel;
  const reasoningEfforts: readonly string[] = agent === 'dsh' ? dshReasoningModel?.reasoningEfforts ?? [] : agent === 'claude-code' ? CLAUDE_REASONING_EFFORTS : selectedModel?.reasoningEfforts ?? [];
  const reasoningNote = agent !== 'codex' && agent !== 'antigravity' ? undefined : !catalogReady ? '正在读取当前模型目录'
    : reasoningEfforts.length === 0 ? '当前模型目录不可得或未声明可调整的思考等级'
    : mode.kind === 'session' && session?.reasoningEffort !== undefined && !reasoningEfforts.includes(session.reasoningEffort) ? '当前档位未在当前模型目录中声明，请重新选择' : undefined;
  const currentProvider = providerOf(currentProviderId);
  const providerLabel = currentProvider?.name ?? agentText(agent).nativeLabel;

  const groups = useMemo(() => {
    const all = modelGroups(agent, agentMeta, providers);
    if (mode.kind === 'new') return all;
    const own = all.find((group) => group.providerId === (session?.providerId ?? null));
    const groups = own ? all : [{ key: 'own', providerId: session?.providerId ?? null, title: providerLabel, models: [], disabled: false }, ...all];
    return groups.map(group => group.providerId === (session?.providerId ?? null) && sessionModels.length > 0 ? { ...group, models: sessionModels } : group);
  }, [agent, agentMeta, providers, mode.kind, session?.providerId, sessionModels, providerLabel]);

  const conversations = useMemo(() => {
    if (!mention.open) return [];
    const list = store.getSessions().filter((item) => item.workspaceId === workspaceId && item.id !== sessionId);
    if (mention.query === '') return list.slice(0, 8);
    return list.filter((item) => (item.title ?? '').toLowerCase().includes(mention.query.toLowerCase())).slice(0, 8);
  }, [mention.open, mention.query, sessionId, workspaceId, store.getVersion()]);

  const filteredFiles = useMemo(() => {
    if (!mention.open) return [];
    if (mention.query === '') return files.slice(0, 8);
    return files.filter((file) => file.path.toLowerCase().includes(mention.query.toLowerCase())).slice(0, 8);
  }, [files, mention.open, mention.query]);

  const persist = (value: string): void => {
    if (controls.drafts.snapshot()?.sessionId !== draftSessionId || controls.drafts.loading()) return;
    controls.drafts.update(value);
  };
  useEffect(() => {
    const draft = controls.drafts.snapshot();
    if (mode.kind === 'session' && session === undefined) return;
    if (agent !== 'codex' && draft?.sessionId === draftSessionId && draft.contentParts.collaborationMode !== undefined) {
      const { collaborationMode: _mode, ...contentParts } = draft.contentParts;
      controls.drafts.update(draft.text, contentParts);
    }
  }, [agent, draftSessionId, controls, preparationVersion, mode.kind, session]);

  const updateText = (value: string, manual = true): void => {
    if (manual) promptHistory.current = { index: -1, draftBeforeHistory: '' };
    setMenu(null);
    setText(value);
    persist(value);
    // "/" 开头：列出该 Agent 自己的命令（F8）。
    setSlashOpen(value.startsWith('/') && !value.includes('\n') && !value.includes(' '));
    const cursor = textareaRef.current?.selectionStart ?? value.length;
    const before = value.slice(0, cursor);
    const at = before.lastIndexOf('@');
    if (at >= 0 && (at === 0 || /\s/.test(before[at - 1] ?? ' ')) && !/\s/.test(before.slice(at + 1))) {
      setMention({ open: true, query: before.slice(at + 1), start: at });
    } else {
      setMention({ open: false, query: '', start: 0 });
    }
  };

  const updateTransientHistoryText = (value: string): void => {
    setMenu(null);
    setSlashOpen(false);
    setMention({ open: false, query: '', start: 0 });
    setText(value);
  };

  const commitPromptHistory = (): void => {
    if (promptHistory.current.index < 0) return;
    promptHistory.current = { index: -1, draftBeforeHistory: '' };
    persist(text);
  };

  const insertAtMention = (insert: string): void => {
    const cursor = textareaRef.current?.selectionStart ?? text.length;
    const next = `${text.slice(0, mention.start)}${insert}${text.slice(cursor)}`;
    promptHistory.current = { index: -1, draftBeforeHistory: '' };
    setText(next);
    persist(next);
    setMention({ open: false, query: '', start: 0 });
    textareaRef.current?.focus();
  };

  const openWebCommand = (command: SlashCommand, line: string): boolean => {
    if (agent !== 'codex' || command.route !== 'web' || parseSlashInput(line)?.rawArguments.trim() !== ''
      || !['model', 'permissions', 'plan'].includes(command.action ?? '')) return false;
    const draft = controls.drafts.snapshot();
    if (!draft) return false;
    controls.drafts.update('', { ...draft.contentParts, ...(command.action === 'plan' ? { collaborationMode: 'plan' as const } : {}), parts: draft.contentParts.parts.filter(part => part.type !== 'text') });
    setSlashOpen(false);
    if (command.action === 'model') setMenu('model');
    else if (command.action === 'permissions') setMenu('mode');
    return true;
  };

  const submit = async (intent: ComposerIntent = running ? 'queue' : 'send'): Promise<void> => {
    if (uncertainTurn) return;
    if (submitting.current || providerSwitch.blocked || setting.busy) return;
    if (sessionId !== null && store.isViewingConversationHistory(sessionId)) { setError('正在查看此前对话，请先返回当前对话'); return; }
    submitting.current = true;
    setError(null); setBusy(true);
    const expectedTurnId = intent === 'steer' ? store.getTurns(sessionId ?? '').findLast(turn => ['starting', 'running', 'waiting'].includes(turn.state) && turn.pending === undefined)?.turnId : undefined;
    try {
      commitPromptHistory();
      const parsed = parseSlashInput(text);
      if (parsed) {
        const reason = controls.input.commandReason();
        if (reason !== undefined) throw new Error(reason);
      }
      if (parsed && sessionId === null) {
        const token = controls.drafts.token();
        const catalog = await api.previewSlashCommands(agent, workspaceId || undefined);
        if (!token || !controls.drafts.accepts(token) || controls.drafts.token()?.revision !== token.revision) return;
        if (catalog.status === 'error') throw new Error(catalog.reason ?? '原生指令目录读取失败');
        const command = slashCommandFor(catalog.commands, text);
        if (!command && catalog.complete !== false) throw new Error(catalog.reason ?? '当前原生目录没有此指令，请核对名称或重新读取目录');
        if (command?.available === false) throw new Error(command.reason ?? '此原生指令在当前平台不可用');
        if (attachmentParts.length > 0 && command?.supportsAttachments === false) throw new Error('此指令未声明附件能力，附件和正文仍保留在草稿中');
        if (command && openWebCommand(command, text)) return;
      }
      if (parsed && sessionId !== null) {
        const token = controls.drafts.token();
        const commandLine = text;
        const prepared = controls.input.prepareContent() as InputContent;
        if (!token) throw new Error('草稿正在恢复');
        const catalog = await api.slashCommands(sessionId);
        if (!controls.drafts.accepts(token) || controls.drafts.token()?.revision !== token.revision) return;
        if (catalog.status === 'error') throw new Error(catalog.reason ?? '原生指令目录读取失败');
        const command = slashCommandFor(catalog.commands, text);
        if (!command) throw new Error('当前原生目录没有此指令，请核对名称或重新读取目录');
        if (command.available === false) throw new Error(command.reason ?? '此原生指令在当前平台不可用');
        if (attachmentParts.length > 0 && command.supportsAttachments === false) throw new Error('此指令未声明附件能力，附件和正文仍保留在草稿中');
        if (command.route === 'native-control') {
          await controls.drafts.flush();
          if (!controls.drafts.accepts(token)) return;
          const commandId = randomUuid(); slashDraftTokens.current.set(commandId, token);
          setSlashResponse(undefined); setSlashRequest({ commandId, line: commandLine, revision: catalog.revision, contentParts: prepared }); setSlashOpen(false); return;
        }
        if (command.route === 'native-terminal' || command.route === 'web' && parsed.rawArguments.trim() !== '') {
          store.requestNativeCommand(sessionId, text); setSlashOpen(false); return;
        }
        if (command.route === 'web') {
          setSlashOpen(false);
          if (command.action === 'model') setMenu('model');
          else if (command.action === 'permissions') setMenu('mode');
          else if (command.action === 'skills') setMenu('skill');
          else if (command.action === 'plan') {
            const draft = controls.drafts.snapshot(); if (draft) controls.drafts.update('', { ...draft.contentParts, collaborationMode: 'plan', parts: draft.contentParts.parts.filter(part => part.type !== 'text') });
          }
          return;
        }
      }
      const result = await controls.input.submit(intent, async input => {
        const contentParts = input.contentParts as InputContent;
        if (mode.kind === 'new') return mode.onSubmit(input.text, contentParts);
        return store.sendStructuredMessage(input.sessionId, input.text, contentParts, input.intent, expectedTurnId);
      });
      if (!result.submitted && result.reason !== undefined) setError(result.reason);
      const field = textareaRef.current;
      if (result.submitted && field?.closest('.composer')?.contains(document.activeElement)) field.focus();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally { submitting.current = false; setBusy(false); }
  };

  const attach = async (list: FileList | readonly File[] | null, kind?: UploadKind): Promise<void> => {
    if (list === null || list.length === 0) return;
    const token = controls.drafts.token();
    if (viewingHistory || token?.sessionId !== draftSessionId || controls.drafts.loading()) { setError('当前输入框不可添加附件，请等待草稿恢复或返回当前对话'); return; }
    setSelecting(true); setError(null);
    const errors: string[] = [];
    try {
      for (const file of Array.from(list)) {
        if (!controls.drafts.accepts(token)) break;
        const selectedKind = kind ?? (file.type.startsWith('image/') ? 'image' : agent === 'codex' && file.type.startsWith('audio/') ? 'audio' : 'file');
        try {
          const selected = await controls.input.addAttachment(file, selectedKind);
          if (selected.attached) void controls.uploads.resume(selected.task.id).catch(cause => {
            if (controls.drafts.accepts(token)) setError(cause instanceof Error ? cause.message : String(cause));
          });
        } catch (cause) { errors.push(`${file.name}：${cause instanceof Error ? cause.message : String(cause)}`); }
      }
    } finally {
      if (controls.drafts.accepts(token) && errors.length > 0) setError(errors.join('\n'));
      setSelecting(false);
      if ([imageInputRef.current, attachInputRef.current, audioInputRef.current].includes(document.activeElement as HTMLInputElement | null)) textareaRef.current?.focus();
    }
  };
  const referenceAttachment = async (part: PreparedPart): Promise<void> => {
    const token = controls.drafts.token();
    if (!token || token.sessionId !== draftSessionId || workspaceId === '' || viewingHistory) return;
    setReferencing(true); setError(null);
    try {
      await controls.input.referenceAttachment(part, fileId => api.copyAttachmentToWorkspace(workspaceId, fileId));
    } catch (cause) {
      if (controls.drafts.accepts(token)) setError(cause instanceof Error ? cause.message : String(cause));
    } finally { setReferencing(false); }
  };
  const removeAttachment = (part: PreparedPart): void => {
    const current = controls.drafts.snapshot();
    if (current?.sessionId !== draftSessionId) return;
    controls.drafts.update(current.text, { ...current.contentParts, version: 1, parts: current.contentParts.parts.filter(candidate =>
      part.uploadTaskId !== undefined ? candidate.uploadTaskId !== part.uploadTaskId
        : part.type === 'skill' ? candidate.skillId !== part.skillId
        : part.type === 'resource' ? candidate.uri !== part.uri
        : !(candidate.type === part.type && candidate.fileId === part.fileId)) });
    if (part.uploadTaskId !== undefined) void controls.uploads.cancel(part.uploadTaskId).catch(cause => setError(String(cause)));
    textareaRef.current?.focus();
  };

  const pickModel = (providerId: string | null, model: string): void => {
    if (setting.busy || providerSwitch.blocked) return;
    closeMenu();
    if (mode.kind === 'new') {
      rememberModel(agent, providerId, model);
      const { reasoningEffort, ...choice } = mode.choice;
      const supportsPreviousEffort = agent === 'claude-code' || providerId === currentProviderId && modelOptions.find(option => option.id === model)?.reasoningEfforts?.includes(reasoningEffort ?? '') === true;
      mode.onChoice({ ...choice, providerId, model, ...(reasoningEffort === undefined || !supportsPreviousEffort ? {} : { reasoningEffort }) });
    } else if (sessionId !== null && model !== '') {
      if (providerId !== currentProviderId && providerId !== null) void providerSwitch.run(providerId, model);
      else if (model !== session?.model) void setting.change('切换模型', { op: 'set-model', model }).then(accepted => { if (accepted) rememberModel(agent, providerId, model); });
    }
  };

  const pickReasoning = (effort: string): void => {
    if (setting.busy || providerSwitch.blocked || !reasoningEfforts.includes(effort)) return;
    closeMenu();
    if (mode.kind === 'new') { rememberReasoning(agent, effort); mode.onChoice({ ...mode.choice, reasoningEffort: effort }); }
    else if (sessionId !== null) {
      void setting.change('切换思考强度', { op: 'set-reasoning-effort', reasoningEffort: effort }).then(accepted => { if (accepted) rememberReasoning(agent, effort); });
    }
  };

  const pending = sessionId === null ? [] : store.getPending(sessionId).filter((item) => item.status !== 'sent');
  // F14：非 OpenAI 模型、又没有模型目录时，Codex 会用兜底元数据，工具可能不全
  const catalogHint =
    agent === 'codex' &&
    currentProvider !== undefined &&
    currentProvider.codexCatalogPath === undefined &&
    !(currentModel === '' ? currentProvider.models : [currentModel]).some((model) => model.startsWith('gpt-'));
  const stats = sessionId === null ? null : statsFor(sessionId);
  const sendIntent: ComposerIntent = running ? 'queue' : 'send';
  const historyActive = promptHistory.current.index >= 0;
  const blockedReason = parseSlashInput(text)
    ? controls.input.commandReason(historyActive ? text : undefined)
    : controls.input.reason(sendIntent, historyActive ? text : undefined);
  const viewingHistory = sessionId !== null && store.isViewingConversationHistory(sessionId);
  const sendDisabled = busy || providerSwitch.blocked || setting.busy || blockedReason !== undefined || viewingHistory || !!uncertainTurn;
  const blockingQuestions = sessionId === null || viewingHistory ? [] : latestQuestions(store.getConversationEvents(sessionId, false))
    .filter(event => (event.data as { isBlocking?: boolean }).isBlocking !== false && awaitsQuestionAnswer(event));
  const questionContext = JSON.stringify([sessionId, blockingQuestions.map(event => event.itemKey)]);
  const canCompactForQuestions = blockingQuestions.length > 0 && !controls.drafts.loading()
    && controls.drafts.snapshot()?.sessionId === draftSessionId && text === '' && attachmentParts.length === 0
    && uploadTasks.every(task => task.state === 'completed' || task.state === 'cancelled')
    && !selecting && !referencing && !busy && !setting.busy && setting.error === undefined && error === null && stopError === undefined && slashRequest === undefined;
  const compactForQuestions = canCompactForQuestions && !composing && openedQuestionContext !== questionContext;

  useEffect(() => {
    if (agent !== 'codex' || workspaceId === '' || viewingHistory || selecting || referencing || controls.input.busy() || controls.drafts.loading()) return;
    const token = controls.drafts.token();
    if (token?.sessionId !== draftSessionId) return;
    const key = (part: PreparedPart) => `${workspaceId}:${token.sessionId}:${token.generation}:${part.uploadTaskId ?? part.fileId}`;
    const part = attachmentParts.find(part => part.type === 'file' && !autoReferenceAttempts.current.has(key(part))
      && (part.uploadTaskId === undefined ? part.fileId !== undefined : controls.uploads.get(part.uploadTaskId)?.state === 'completed'));
    if (part === undefined) return;
    // Run once per file/draft generation. A failed copy stays available for
    // an explicit retry; successful batches advance one file at a time.
    autoReferenceAttempts.current.add(key(part));
    void referenceAttachment(part);
  }, [agent, workspaceId, draftSessionId, preparationVersion, selecting, referencing, viewingHistory, controls]);

  if (compactForQuestions) return <div className="composer-wrap composer-question-mode" data-testid="composer">
    <div className="composer-question-controls" data-testid="question-composer-compact">
      <span>请在上方问题卡中回答</span>
      <button type="button" className="btn" onClick={() => {
        setOpenedQuestionContext(questionContext);
        requestAnimationFrame(() => textareaRef.current?.focus());
      }}>发送其他消息</button>
      {running ? <button type="button" className="send-btn stop-btn" onClick={() => sessionId !== null && store.interrupt(sessionId, stopTurnId)} aria-label={stopTitle} title={stopTitle} data-testid="stop-button"><Icon name="stop" size={16} /><span>停止</span></button> : null}
    </div>
  </div>;

  return (
    <div className="composer-wrap" data-testid="composer">
      {sessionId && uncertainTurn && !viewingHistory ? <ContinueAfterLoss key={sessionId + uncertainTurn} sessionId={sessionId} turnId={uncertainTurn} /> : null}
      {canCompactForQuestions && openedQuestionContext === questionContext ? <button type="button" className="btn composer-return-question" onClick={() => setOpenedQuestionContext(undefined)}>收起消息框，继续回答</button> : null}
      <div className={`composer${draggingFiles ? ' is-file-dragover' : ''}`}
        onFocusCapture={() => setComposing(true)}
        onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setComposing(false); }}
        onDragEnter={event => {
          if (!event.dataTransfer.types.includes('Files')) return;
          event.preventDefault(); dragDepth.current++; setDraggingFiles(true);
        }}
        onDragOver={event => {
          if (!event.dataTransfer.types.includes('Files')) return;
          event.preventDefault(); event.dataTransfer.dropEffect = 'copy';
        }}
        onDragLeave={event => {
          if (!event.dataTransfer.types.includes('Files')) return;
          dragDepth.current = Math.max(0, dragDepth.current - 1);
          if (dragDepth.current === 0) setDraggingFiles(false);
        }}
        onDrop={event => {
          dragDepth.current = 0; setDraggingFiles(false);
          if (!event.dataTransfer.types.includes('Files')) return;
          event.preventDefault(); void attach(Array.from(event.dataTransfer.files));
        }}
      >
        {draggingFiles ? <div className="composer-drop-overlay" role="status">松开以上传文件或图片</div> : null}
        {attachmentParts.length > 0 ? <div className="attachments" data-testid="composer-attachments">
          {attachmentParts.map((part, index) => {
            const task = part.uploadTaskId === undefined ? undefined : controls.uploads.get(part.uploadTaskId);
            const uploaded = task?.fileId === undefined ? part : { ...part, fileId: task.fileId };
            return <span className="attachment-chip" key={part.uploadTaskId ?? `${part.fileId}-${index}`}>
              <AttachmentPreview part={uploaded} blob={task?.blob} />
              {part.type === 'file' ? <button type="button" disabled={!workspaceId || referencing || controls.drafts.loading() || viewingHistory || !uploaded.fileId || task !== undefined && task.state !== 'completed'}
                title="把原文件保存到当前工作区，并将路径加入可编辑正文，供 Agent 的文件工具读取"
                onClick={() => void referenceAttachment(part)}>{agent === 'codex' ? '重试文件准备' : '放入工作区并引用'}</button> : null}
              {task !== undefined && task.state !== 'completed' ? <span role="status">{task.state === 'failed' ? task.error ?? '上传失败' : task.state === 'paused' ? '已暂停' : task.state === 'cancelled' ? '已取消' : `正在上传 ${task.received.length} 个分片`}</span> : null}
              {task?.state === 'uploading' ? <button type="button" onClick={() => void controls.uploads.pause(task.id)}>暂停</button> : null}
              {task !== undefined && ['paused', 'failed', 'queued'].includes(task.state) ? <button type="button" onClick={() => void controls.uploads.resume(task.id).catch(cause => setError(String(cause)))}>继续上传</button> : null}
              <button type="button" className="icon-btn" aria-label="移除附件" onClick={() => removeAttachment(part)}><Icon name="x" size={12} /></button>
            </span>;
          })}
        </div> : null}
        {uploadTasks.filter(task => task.state !== 'completed' && task.state !== 'cancelled' && !attachmentParts.some(part => part.uploadTaskId === task.id)).map(task => <div key={task.id} role="status">
          原会话的附件仍已保存：{task.name}
          <button type="button" onClick={() => { const token = controls.drafts.token(); if (token !== undefined) controls.input.appendPart(token, { type: task.kind, uploadTaskId: task.id, name: task.name, mime: task.mime, sha256: task.sha256, size: task.size }); }}>恢复到草稿</button>
          <button type="button" onClick={event => {
            const restoreFocus = document.activeElement === event.currentTarget;
            void controls.uploads.cancel(task.id).then(() => { if (restoreFocus) textareaRef.current?.focus(); }).catch(cause => setError(String(cause)));
          }}>取消上传</button>
        </div>)}

        <label className="visually-hidden" htmlFor={`composer-${sessionId ?? 'new'}`}>
          消息
        </label>
        <textarea
          id={`composer-${sessionId ?? 'new'}`}
          ref={textareaRef}
          data-testid={isSession ? 'composer-input' : 'new-session-input'}
          className="composer-input"
          placeholder={`发消息给 ${agentText(agent).name}，/ 调用它的指令，@ 引用文件或会话`}
          value={text}
          disabled={viewingHistory || controls.drafts.loading() || controls.drafts.snapshot()?.sessionId !== draftSessionId}
          rows={1}
          onChange={(event) => updateText(event.target.value)}
          onPaste={event => {
            const files = Array.from(event.clipboardData.files);
            if (files.length === 0) return;
            event.preventDefault();
            const field = event.currentTarget;
            const pastedText = event.clipboardData.getData('text/plain');
            if (pastedText !== '') {
              const start = field.selectionStart; const end = field.selectionEnd;
              const next = `${text.slice(0, start)}${pastedText}${text.slice(end)}`;
              updateText(next);
              requestAnimationFrame(() => { field.setSelectionRange(start + pastedText.length, start + pastedText.length); });
            }
            void attach(files);
          }}
          onCompositionStart={() => { imeComposing.current = true; compositionEndedAt.current = undefined; }}
          onCompositionEnd={() => { imeComposing.current = false; compositionEndedAt.current = performance.now(); }}
          onKeyDown={(event) => {
            const field = event.currentTarget;
            const nativeEvent = event.nativeEvent;
            if (!imeComposing.current && sessionId !== null && shouldStepPromptHistory(nativeEvent, field.selectionStart, field.selectionEnd, text.length,
              promptHistory.current.index >= 0, slashOpen || mention.open)) {
                const prompts: string[] = [];
                for (const item of store.getConversationEvents(sessionId)) {
                  if (item.kind !== 'user.message') continue;
                  const value = (item.data as { text?: unknown }).text;
                  if (typeof value === 'string' && value !== '' && prompts[prompts.length - 1] !== value) prompts.push(value);
                }
                prompts.reverse();
                if (prompts.length > 0) {
                  event.preventDefault();
                  const direction = event.key === 'ArrowUp' ? 'up' : 'down';
                  const result = stepPromptHistory(promptHistory.current, direction, text, prompts);
                  promptHistory.current = result.state;
                  updateTransientHistoryText(result.text);
                  requestAnimationFrame(() => {
                    const position = direction === 'up' ? 0 : result.text.length;
                    field.setSelectionRange(position, position);
                  });
                  return;
                }
            }
            // Some IMEs clear isComposing on their confirmation Enter but
            // still identify that event with the IME key code 229.
            if (shouldSubmitComposerEnter(event.nativeEvent, compositionEndedAt.current, performance.now())) {
              event.preventDefault();
              void submit();
            }
            if (event.key === 'Escape') {
              setMention({ open: false, query: '', start: 0 });
              setSlashOpen(false);
            }
          }}
        />

        <div className="composer-bar" ref={barRef}>
          {text.length >= 1000 ? <span className="composer-char-count">{text.length.toLocaleString()} 字</span> : null}
          {/* 附件 */}
          <span className="menu-anchor composer-attach">
            <button
              type="button"
              className="round-btn"
              aria-label="添加附件"
              aria-haspopup="menu"
              aria-expanded={menu === 'attach'}
              disabled={uploading || controls.drafts.loading()}
              onClick={() => setMenu(menu === 'attach' ? null : 'attach')}
              data-testid="attach-button"
            >
              <Icon name="plus" size={16} strokeWidth={1.9} />
            </button>
            {menu === 'attach' ? (
              <div className="menu up left" role="menu">
                <button type="button" role="menuitem" className="menu-item" onClick={() => {
                  if (imageRequiresModelChange) { setMenu('model'); return; }
                  setMenu(null); imageInputRef.current?.click();
                }}>
                  <Icon name="image" />
                  {imageRequiresModelChange ? '选择支持图片的模型' : '添加图片'}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  disabled={workspaceId === ''}
                  onClick={() => {
                    setMenu(null);
                    attachInputRef.current?.click();
                  }}
                  data-testid="add-file"
                >
                  <Icon name="paperclip" />
                  <span className="menu-item-body">
                    添加文件
                    <span className="menu-item-sub">{agent === 'codex' ? '上传后自动放入工作区，文件路径显示在正文中' : '支持原生附件，也可放入工作区并引用路径'}</span>
                  </span>
                </button>
                {agent === 'codex' && selectedModel?.inputModalities?.includes('audio') ? <button type="button" role="menuitem" className="menu-item" onClick={() => { setMenu(null); audioInputRef.current?.click(); }}>添加音频</button> : null}
                {agent === 'codex' ? <button type="button" role="menuitem" className="menu-item" disabled={!workspaceId} onClick={() => setMenu('skill')}>添加原生技能</button> : null}
              </div>
            ) : null}
            {menu === 'skill' ? <div className="menu up left" role="menu" data-testid="input-skill-menu">
              {skillStatus ? <div role="status" className="menu-note">{skillStatus}</div> : null}
              {skills.map(skill => <button type="button" role="menuitem" className="menu-item" key={skill.skillId} disabled={!skill.enabled || skillSource !== skillContext} onClick={() => {
                const token = controls.drafts.token(); if (skillSource !== skillContext || controls.drafts.snapshot()?.sessionId !== draftSessionId) return;
                if (token !== undefined) controls.input.appendPart(token, { type: 'skill', skillId: skill.skillId, name: skill.name }); setMenu(null);
              }}><span className="menu-item-body">{skill.name}<span className="menu-item-sub">{skill.enabled ? skill.description : '已在原生端禁用'}</span></span></button>)}
            </div> : null}
          </span>
          <input
            ref={imageInputRef}
            type="file"
            accept="image/*"
            multiple
            hidden
            data-testid="add-image-input"
            onChange={(event) => {
              void attach(event.target.files, 'image');
              event.target.value = '';
            }}
          />
          <input
            ref={attachInputRef}
            type="file"
            multiple
            hidden
            data-testid="add-file-input"
            onChange={(event) => {
              void attach(event.target.files, 'file');
              event.target.value = '';
            }}
          />
          <input ref={audioInputRef} type="file" accept="audio/*" multiple hidden data-testid="add-audio-input" onChange={event => { void attach(event.target.files, 'audio'); event.target.value = ''; }} />

          {/* Agent */}
          <span className="menu-anchor">
            <button
              type="button"
              className="pill harness"
              aria-haspopup="menu"
              aria-expanded={menu === 'harness'}
              onClick={() => setMenu(menu === 'harness' ? null : 'harness')}
              data-testid="harness-pill"
              data-agent={agent}
            >
              <AgentMark agent={agent} strong />
              <span className="pill-text">{agentText(agent).name}</span>
              {isSession ? <Icon name="lock" size={12} strokeWidth={2} className="lock" label="会话创建后固定" /> : <Icon name="chevronDown" size={12} strokeWidth={2} className="caret" />}
            </button>
            {menu === 'harness' ? (
              <div className="menu up left" role="menu" style={{ width: 340 }} data-testid="harness-menu">
                {mode.kind === 'session' ? (
                  <>
                    <div className="menu-head">
                      <strong>这个会话由 {agentText(agent).name} 运行</strong>
                      <span>新建接续会话可选择当前 Agent 或其他 Agent，最后一条回答会放入新会话的输入框。</span>
                    </div>
                    <div className="menu-sep" />
                    {AGENT_IDS.map((id) => (
                      <button
                        key={id}
                        type="button"
                        role="menuitem"
                        className="menu-item"
                        disabled={!agentAvailable(id, meta, providers)}
                        onClick={() => {
                          setMenu(null);
                          mode.onContinueIn(id);
                        }}
                        data-testid={`continue-in-${id}`}
                      >
                        <AgentMark agent={id} size="md" />
                        <span className="menu-item-body">
                          在 {agentText(id).name} 中继续…
                          <span className="menu-item-sub">
                            {agentAvailable(id, meta, providers) ? '新建接续会话，把最后一条回答放进输入框（可改，不会自动发送）' : '这个 Agent 现在不可用'}
                          </span>
                        </span>
                      </button>
                    ))}
                  </>
                ) : (
                  AGENT_IDS.map((id) => (
                    <button
                      key={id}
                      type="button"
                      role="menuitemradio"
                      aria-checked={id === agent}
                      className="menu-item"
                      disabled={!agentAvailable(id, meta, providers)}
                      onClick={() => {
                        setMenu(null);
                        mode.onAgentChange(id);
                      }}
                    >
                      <AgentMark agent={id} size="md" />
                      <span className="menu-item-body">
                        {agentText(id).name}
                        <span className="menu-item-sub">{agentText(id).strength}</span>
                      </span>
                      {id === agent ? <Icon name="check" size={15} strokeWidth={2.2} className="check" /> : null}
                    </button>
                  ))
                )}
              </div>
            ) : null}
          </span>

          {/* 访问模式 */}
          {accessModes.length > 0 ? (
            <span className="menu-anchor">
              <button
                type="button"
                className="pill"
                aria-haspopup="menu"
                aria-expanded={menu === 'mode'}
                onClick={() => { if (menu !== 'mode') setWorkspaceModes(undefined); setMenu(menu === 'mode' ? null : 'mode'); }}
                data-testid="access-mode"
                disabled={mode.kind === 'session' && session === undefined}
              >
                <Icon name="shield" size={14} strokeWidth={1.9} />
                <span className="permission-dot" data-phase={permissions?.phase ?? 'inherit'} aria-label={permissions?.phase === 'unknown' ? '上次确认值，可在菜单中回读' : permissions?.phase === 'failed' ? '切换失败，请重新选择' : permissions?.phase === 'observed' ? '已确认' : '下一条消息的设置'} />
                <span className="pill-text" title={permissions?.error ?? (permissions?.phase === 'pending' ? `请求：${currentMode?.label ?? '沿用原生权限'}` : undefined)}>{accessLabel}</span>
                <Icon name="chevronDown" size={12} strokeWidth={2} className="caret" />
              </button>
              {menu === 'mode' ? (
                <div className="menu up left" role="menu" style={{ width: 300 }}>
                  <div className="menu-group-title">下一条消息的权限</div>
                  {isSession ? <div className="permission-readback" data-testid="permission-readback">
                    <span>{permissions?.phase === 'observed' ? `已确认：${accessLabel}` : permissions?.effective ? `上次确认：${effectiveMode?.label ?? permissions.effective}` : '此连接尚未报告实际权限'}</span>
                    {permissions?.phase === 'pending' ? <span>所选权限从下一条消息生效</span> : permissions?.phase === 'unknown' ? <span>连接后可重新读取</span> : null}
                    {permissions?.phase === 'failed' ? <span role="alert">{permissions.error ?? '权限切换失败，请重新选择'}</span> : null}
                    <button type="button" className="btn small ghost" disabled={setting.busy || providerSwitch.blocked} data-testid="refresh-permissions" onClick={() => {
                      if (sessionId !== null) void setting.run('读取权限', async () => { await api.refreshPermissions(sessionId); });
                    }}>{setting.busy ? '正在读取…' : '重新读取权限'}</button>
                  </div> : null}
                  {accessModes.map((item) => {
                    // 以 root 运行时 Claude Code 不允许 bypassPermissions（MODE-claude-01）
                    const blocked = !isAccessModeSelectable(agent, item, rootBlocked);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={item.id === currentMode?.id}
                        className="menu-item"
                        disabled={blocked || setting.busy || providerSwitch.blocked}
                        title={item.reason ?? (blocked ? '以 root 运行时 Claude Code 不允许此模式' : undefined)}
                        data-testid={`access-mode-${item.id}`}
                        onClick={() => {
                          closeMenu();
                          if (mode.kind === 'session') {
                            if (sessionId !== null) void setting.change('切换权限', { op: 'set-access-mode', accessMode: item.id }).then(accepted => { if (accepted) rememberAccessMode(agent, item.id); });
                          } else {
                            mode.onAccessMode(item.id);
                          }
                        }}
                      >
                        <span className="menu-item-body">
                          {item.label}
                          <span className="menu-item-sub">{item.reason ?? (blocked ? '以 root 运行时 Claude Code 不允许此模式' : item.id)}</span>
                        </span>
                        {item.id === currentMode?.id ? <Icon name="check" size={15} strokeWidth={2.2} className="check" /> : null}
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </span>
          ) : null}

          {agent === 'codex' ? <span className="menu-anchor">
            <button type="button" className="pill" aria-label={`执行方式：${workModeLabel}`} aria-haspopup="menu" aria-expanded={menu === 'work'}
              data-testid="codex-input-mode" data-mode={requestedWorkMode ?? ''}
              disabled={controls.drafts.loading() || controls.drafts.snapshot()?.sessionId !== draftSessionId}
              title={requestedWorkMode === undefined ? '选择直接执行或先做计划' : `下一条消息：${workModeLabel}`}
              onClick={() => setMenu(menu === 'work' ? null : 'work')}>
              <span className="pill-text">{workModeLabel}</span><Icon name="chevronDown" size={12} strokeWidth={2} className="caret" />
            </button>
            {menu === 'work' ? <div className="menu up left" role="menu" aria-label="执行方式" style={{ width: 260 }}>
              <div className="menu-group-title">执行方式</div>
              {([{ id: '', label: '保持当前方式' }, { id: 'default', label: '直接执行' }, { id: 'plan', label: '先做计划' }] as const).map(item => <button
                key={item.id} type="button" role="menuitemradio" className="menu-item" aria-checked={(requestedWorkMode ?? '') === item.id}
                disabled={item.id !== '' && !inputModes.modes.some(mode => mode.id === item.id)}
                onClick={() => {
                  const draft = controls.drafts.snapshot(); if (draft?.sessionId !== draftSessionId) return;
                  const { collaborationMode: _old, ...contentParts } = draft.contentParts;
                  controls.drafts.update(draft.text, { ...contentParts, ...(item.id === '' ? {} : { collaborationMode: item.id }) });
                  setMenu(null);
                }}>
                {item.label}{(requestedWorkMode ?? '') === item.id ? <Icon name="check" size={15} className="check" /> : null}
              </button>)}
              <div className="menu-note">选择后从下一条消息开始使用。保持当前方式不会改变已有设置。</div>
              {inputModes.reason === undefined ? null : <div className="menu-note" role="status">暂时无法切换执行方式。<button type="button" className="btn small ghost" onClick={() => setModeCatalogRevision(value => value + 1)}>重试</button></div>}
            </div> : null}
          </span> : null}

          <span className="grow" />

          <span className="menu-anchor composer-model-settings">
            <button type="button" className="pill model-trigger" aria-haspopup="menu" aria-expanded={menu === 'model'}
              onClick={() => setMenu(menu === 'model' ? null : 'model')} data-testid="model-menu" data-provider={currentProvider?.name ?? ''} data-model={currentModel}
              aria-busy={setting.busy || providerSwitch.blocked} title={`${providerLabel}${currentModel === '' ? '' : ` · ${currentModel}`}`}>
              <span className="pill-text" data-testid="model-label">{currentModel === '' ? '默认模型' : modelOptions.find(option => option.id === currentModel)?.label ?? currentModel}</span>
              <span className="pill-sub pill-text">{providerLabel}</span><Icon name="chevronDown" size={12} className="caret" />
            </button>
            <button type="button" className="pill reasoning-trigger" aria-haspopup="menu" aria-expanded={menu === 'reasoning'} onClick={() => setMenu(menu === 'reasoning' ? null : 'reasoning')} data-testid="reasoning-menu"
              aria-busy={setting.busy} disabled={agent === 'dsh' && reasoningEfforts.length === 0} title={reasoningNote ?? '思考强度，从下一条消息生效'}>
              <span className="pill-text">思考 {currentReasoning}</span><Icon name="chevronDown" size={12} className="caret" />
            </button>
            {menu === 'model' || menu === 'reasoning' ? <ModelSettingsMenu key={agent + ':' + currentProviderId} view={menu} onView={setMenu} agent={agent} groups={groups} options={modelOptions} providerId={currentProviderId} model={currentModel}
              sessionPreset={mode.kind === 'new' ? mode.sessionPreset : undefined}
              providerSettingsLink={<Link to="/settings/providers" search={{ agent: AGENT_IDS.find(id => id === agent) }} className="menu-item" role="menuitem">管理 Provider</Link>}
              blocked={setting.busy || providerSwitch.blocked} crossProviderBlocked={isSession && (running || busy || uploading || agent === 'antigravity')} onPick={pickModel}
              onReadableContinuation={sessionId !== null && agent === 'codex' && session?.nativeId && !session.archived ? () => {
                setMenu(null); setReadableSessionId(sessionId);
              } : undefined}>
              <div className="menu-group-title">思考强度</div>
              {reasoningNote === undefined ? null : <div className="menu-note" data-testid="reasoning-catalog-note">{reasoningNote}</div>}
              {agent === 'codex' && selectedModel?.source === 'provider-config' ? <div className="menu-note">档位来自此 Provider 的配置声明，实际支持以原生结果为准。</div> : null}
              {(agent === 'dsh' || agent === 'codex') && mode.kind === 'new' ? <button type="button" role="menuitemradio" aria-checked={mode.choice.reasoningEffort === undefined} className="menu-item" onClick={() => {
                const { reasoningEffort: _effort, ...choice } = mode.choice; rememberReasoning(agent, undefined); mode.onChoice(choice); closeMenu();
              }}>沿用原生</button> : null}
              {reasoningEfforts.map(effort => <button key={effort} type="button" role="menuitemradio" aria-checked={effort === currentReasoning} className="menu-item" disabled={setting.busy || providerSwitch.blocked} onClick={() => pickReasoning(effort)}>{effort}{effort === currentReasoning ? <Icon name="check" size={15} className="check" /> : null}</button>)}
              <div className="menu-note">从下一条消息生效</div>
            </ModelSettingsMenu> : null}
          </span>

          {running ? (
            <>
              <button
                type="button"
                className="send-btn"
                onClick={() => void submit()}
                disabled={sendDisabled}
                aria-label="排队发送"
                title="加入队列（Enter）"
                data-testid={isSession ? 'queue-send-button' : 'new-session-send'}
              >
                <Icon name="arrowUp" size={17} strokeWidth={2.2} />
              </button>
              {capabilitiesRef.current.intents.includes('steer') ? <button type="button" className="btn" onClick={() => void submit('steer')} disabled={viewingHistory || busy || setting.busy || providerSwitch.blocked || controls.input.reason('steer') !== undefined} title={controls.input.reason('steer')} data-testid="steer-send-button">介入当前轮</button> : null}
              <button type="button" className="send-btn stop-btn" onClick={() => sessionId !== null && store.interrupt(sessionId, stopTurnId)} aria-label={stopTitle} title={stopTitle} data-testid="stop-button">
                <Icon name="stop" size={16} />
                {agent === 'claude-code' ? <span>{perTaskStop === true ? '本轮' : perTaskStop === false ? '全部' : '停止'}</span> : null}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="send-btn"
              onClick={() => void submit()}
              disabled={sendDisabled}
              aria-label="发送"
              title="发送（Enter）"
              data-testid={isSession ? 'send-button' : 'new-session-send'}
            >
              <Icon name="arrowUp" size={17} strokeWidth={2.2} />
            </button>
          )}

          {slashOpen ? (
            <div className="menu up left mention-menu" role="menu" data-testid="slash-menu" style={{ maxHeight: 'min(60vh, 480px)', overflowY: 'auto' }}>
              <div className="menu-group-title">{agentText(agent).name} 的指令</div>
              {slashCommands.length > 0 && slashReason ? <div className="menu-note">{slashReason}</div> : null}
              {slashCommands.length === 0 ? <div className="menu-note">{slashStatus === 'loading' ? '正在读取原生命令目录…' : slashReason || '没有返回可用的原生指令'}</div> : null}
              {slashStatus === 'error' ? <button type="button" onClick={() => setSlashCatalogRevision(value => value + 1)}>重新读取指令</button> : null}
              {slashCommands
                .filter((command) => command.name.startsWith(text) || command.aliases?.some(alias => alias.startsWith(text)))
                .map((command, index) => (
                  <button
                    key={`${command.name}:${index}`}
                    type="button"
                    className="menu-item"
                    disabled={command.available === false}
                    onClick={() => {
                      const selected = command.name.startsWith(text) ? command.name : command.aliases?.find(alias => alias.startsWith(text)) ?? command.name;
                      if (sessionId === null && openWebCommand(command, selected)) return;
                      setText(selected);
                      persist(selected);
                      setSlashOpen(false);
                      textareaRef.current?.focus();
                    }}
                  >
                    <span className="mono" style={{ fontSize: 13 }}>
                      {command.name}
                    </span>
                    {command.description === undefined ? null : <span className="menu-item-sub">{command.description}</span>}
                    <span className="menu-item-sub">{command.route === 'native-terminal' ? '原生终端' : command.route === 'native-control' ? '原生 API' : command.route === 'web' ? '网页入口' : '原生指令'}{command.argumentHint ? ` · ${command.argumentHint}` : ''}{command.source ? ` · ${command.source}` : ''}{command.aliases?.length ? ` · ${command.aliases.join(', ')}` : ''}</span>
                    {sessionId === null && command.route !== 'web' ? <span className="menu-item-sub">发送时创建会话并执行</span> : null}
                  </button>
                ))}
            </div>
          ) : null}

          {mention.open ? (
            <div className="menu up left mention-menu" role="menu" data-testid="at-menu">
              <div className="menu-group-title">文件</div>
              {filteredFiles.length === 0 ? <div className="menu-note">没有匹配的文件</div> : null}
              {filteredFiles.map((file) => (
                <button key={file.path} type="button" className="menu-item" onClick={() => insertAtMention(file.path)}>
                  <Icon name="fileText" />
                  <span className="menu-item-body">
                    {file.name}
                    <span className="menu-item-sub">{file.path}</span>
                  </span>
                </button>
              ))}
              <div className="menu-sep" />
              <div className="menu-group-title">
                会话
                <small>插入该会话最后一条回答的原文</small>
              </div>
              {conversations.length === 0 ? <div className="menu-note">同一工作区没有其他会话</div> : null}
              {conversations.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    const draft = controls.drafts.snapshot();
                    if (draft?.sessionId !== draftSessionId) return;
                    const expected = ++replyRequest.current;
                    const cursor = textareaRef.current?.selectionStart;
                    setError(null);
                    void store.readLatestCompletedAnswer(item.id).then(answer => {
                      const current = controls.drafts.snapshot();
                      if (expected !== replyRequest.current || current?.sessionId !== draft.sessionId || current.text !== draft.text
                        || textareaRef.current?.selectionStart !== cursor) return;
                      insertAtMention(answer);
                    }).catch(cause => {
                      const current = controls.drafts.snapshot();
                      if (expected === replyRequest.current && current?.sessionId === draft.sessionId && current.text === draft.text)
                        setError(cause instanceof Error ? cause.message : String(cause));
                    });
                  }}
                >
                  <AgentMark agent={item.agent} />
                  {item.title ?? '新会话'}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      </div>
      {stopError === undefined ? null : <div className="composer-error" role="alert">{stopError}</div>}
      {setting.busy || setting.error ? <div className={setting.error ? 'composer-error' : 'composer-setting-status'} role={setting.error ? 'alert' : 'status'} data-testid="session-setting-status">{setting.error ?? `${setting.label}…`}</div> : null}
      {providerSwitch.message === undefined ? null : <div className="menu-note" role="status" data-testid="provider-switch-status">
        {providerSwitch.message}{providerSwitch.blocked ? <button type="button" className="btn small ghost" onClick={() => void providerSwitch.query()}>查询切换结果</button> : null}
      </div>}
      {readableSessionId !== undefined && readableSessionId === sessionId ? <ReadableContinuationDialog key={readableSessionId} sessionId={readableSessionId}
        blocked={running || busy || uploading || setting.busy || providerSwitch.blocked} onClose={() => setReadableSessionId(undefined)} /> : null}
      {error !== null ? (
        <div className="composer-error" role="alert">
          {error}
        </div>
      ) : null}
      {slashRequest && sessionId !== null ? <SlashControl key={slashRequest.commandId} sessionId={sessionId} request={slashRequest}
        initialResponse={slashResponse}
        onAccepted={() => { const token = slashDraftTokens.current.get(slashRequest.commandId); slashDraftTokens.current.delete(slashRequest.commandId); if (token && controls.drafts.clearIfUnchanged(token)) void controls.drafts.flush(); }}
        onClose={() => { slashDraftTokens.current.delete(slashRequest.commandId); setSlashRequest(undefined); store.clearSlashControlRequest(sessionId); }} /> : null}
      {controls.drafts.error() !== undefined ? <div className="composer-error" role="alert">
        {controls.drafts.error()?.message}<button type="button" onClick={() => void controls.drafts.retrySave().catch(cause => setError(String(cause)))}>重试保存</button>
        {controls.drafts.error() instanceof DraftConflictError ? <>
          <button type="button" onClick={() => void controls.drafts.resolveConflict('local').catch(cause => setError(String(cause)))}>使用本页草稿</button>
          <button type="button" onClick={() => void controls.drafts.resolveConflict('stored').catch(cause => setError(String(cause)))}>使用已保存草稿</button>
        </> : null}
      </div> : null}
      {controls.synced.state(draftSessionId)?.error !== undefined ? <div className="composer-error" role="status">
        {controls.synced.state(draftSessionId)?.conflict ? '本机与云端草稿内容不同，同步已暂停。本机草稿已保留，请选择要保留的版本。' : controls.synced.state(draftSessionId)?.error}{controls.synced.state(draftSessionId)?.conflict ? <button type="button" onClick={() => void controls.synced.sync(draftSessionId)}>重新检查</button> : <button type="button" onClick={() => void controls.synced.sync(draftSessionId)}>重试同步</button>}
        {controls.synced.state(draftSessionId)?.conflict ? <>
          <button type="button" onClick={() => void controls.synced.useLocal(draftSessionId).catch(cause => setError(String(cause)))}>保留本机，覆盖云端</button>
          <button type="button" onClick={() => {
            void controls.drafts.replaceFromRemote((id, revision) => controls.synced.useRemote(id, revision)).catch(cause => setError(String(cause)));
          }}>使用云端，替换本机</button>
        </> : null}
      </div> : null}
      <div className="composer-stats">
        {sessionId !== null ? <span data-testid="draft-sync-state" data-pending={controls.synced.state(draftSessionId)?.pending === true || controls.synced.state(draftSessionId)?.syncedRevision !== controls.drafts.snapshot()?.revision}>
          {controls.synced.state(draftSessionId)?.pending === false && controls.synced.state(draftSessionId)?.syncedRevision === controls.drafts.snapshot()?.revision ? '草稿已同步' : '草稿已保存在本机，等待云端同步'}
        </span> : null}
        {blockedReason !== undefined && (text !== '' || attachmentParts.length > 0) ? <span role="status" data-testid="input-blocked-reason">{blockedReason}</span> : null}
        {blockedReason?.includes('不一致') ? <button type="button" onClick={() => {
          const current = controls.drafts.snapshot(); if (current === undefined || current.sessionId !== draftSessionId) return;
          controls.drafts.update(current.text, { ...current.contentParts, version: 1, parts: [{ type: 'text', text: current.text }, ...current.contentParts.parts.filter(part => part.type !== 'text')] });
        }}>以当前正文重新准备</button> : null}
        {pending.length > 0 ? <span className="outbox-status">{pending.length} 条待发送</span> : null}
        {catalogHint ? (
          <span className="outbox-status" data-testid="catalog-hint">
            需要模型目录，否则工具可能不可用
          </span>
        ) : null}
        {sessionId !== null && stats !== null ? <>
          <span>{stats.text}</span>
          <SessionTokenCount key={sessionId} sessionId={sessionId} usageSeq={stats.usageSeq}
            resetSeq={session?.conversation?.resetSeq ?? 0} online={store.connectionState === 'online'}
            reconnectedAt={store.lastReconnectAt} routeKey={JSON.stringify([session?.model, session?.providerId])} />
        </> : <span>由 {agentText(agent).name} 运行 · 发送后生成会话地址</span>}
      </div>
    </div>
  );
}

function statsFor(sessionId: string): { text: string; usageSeq: number } {
  return sessionStats(store.getConversationEvents(sessionId));
}

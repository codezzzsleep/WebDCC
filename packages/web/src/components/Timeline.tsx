import { ClaudeHookCard } from './ClaudeHookCard.js';
import { createContext, memo, useCallback, useContext, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type Ref } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { Link } from '@tanstack/react-router';
import type { EventData, InteractionKind, LiveItem, StoredEvent, SubmittedQuestionAnswer, TurnView as ProtocolTurnView, UsageData } from '@webdcc/protocol';
import { goalLabel, isValidEventData, displayCodexAsyncReply, failedFileOperation, fileOperationError, nativePlanText, nativeOperationDeclined, nativeFileChanges, nativeReasoningContent, codexReviewItem, codexCollabCallStatus, codexCollabCallStatusLabel } from '@webdcc/protocol';
import { NativeReasoningContent } from './NativeReasoningContent.js';
import type { DshApprovalRecoveryView } from '@webdcc/protocol';
import { DshQuestionRecovery } from './DshQuestionRecovery.js';
import { useStoreVersion } from '../lib/hooks.js';
import { store, type TurnModel } from '../lib/store.js';
import { api } from '../lib/api.js';
import { duration, shortNumber } from '../lib/format.js';
import { ErrorBoundary } from './ErrorBoundary.js';
import { Icon, Spinner, type IconName } from './Icon.js';
import { Markdown, MarkdownSession, MarkdownWorkspace } from './Markdown.js';
import { AgentError } from './AgentError.js';
import { antigravityExecutorError } from '@webdcc/protocol';
import { ElicitationForm } from './ElicitationForm.js';
import { InputAttachments } from './InputAttachments.js';
import { openDshSubagent } from '../lib/dsh-subagent-navigation.js';
import { DshQuestionWait, useDshQuestionWait } from './DshQuestionWait.js';
import { ClaudeStructuredOutput } from './ClaudeStructuredOutput.js';
import { OlderHistoryRecovery } from './OlderHistoryRecovery.js';
import { CodexNativeToolStatus } from './CodexNativeToolStatus.js';
import { RecoveredHotItem } from './RecoveredHot.js';
import { NativeTerminalResults } from './NativeTerminalResults.js';
import { isIncompleteClaudeOutput, orderClaudeBlocks, presentClaudeOperationalEvent } from '@webdcc/protocol';
import { RecoveredCompletionCard } from './RecoveredCompletion.js';
import { acceptQuestionAnswer, acceptSecretQuestionAnswer, clearQuestionDraft, markSecretQuestionEdited, questionDraftKey, questionDraftVersion, questionHasUnsavedChanges, readQuestionDraft, saveQuestionDraft, subscribeQuestionDrafts } from '../lib/question-drafts.js';
import { awaitsQuestionAnswer, focusQuestion, latestQuestions, needsQuestionAnswer } from '../lib/question-navigation.js';
import { CopyAnswerButton } from './CopyAnswerButton.js';
import { QueuedMessageRecall } from './QueuedMessageRecall.js';
import { SubagentActivity } from './SubagentActivity.js';
import { getSubagentViews } from '../lib/subagent-views.js';
import type { SubagentActivityEntry } from '../lib/subagent-activity.js';
import { isArtifactDelivery } from '../lib/artifact-delivery.js';
import { searchTimelineTurns, totalMatchCount } from '../lib/timeline-search.js';

function useTurns(sessionId: string): TurnModel[] {
  useStoreVersion();
  return useMemo(() => store.getTurns(sessionId), [sessionId, store.getSessionProjectionVersion(sessionId)]);
}

const NO_SUBAGENT_ACTIVITIES: readonly SubagentActivityEntry[] = [];

export interface ReadingPosition { turnId?: string; offset: number; history: boolean }
export interface TimelineNavigation { position: () => ReadingPosition; restore: (position: ReadingPosition) => void; latest: () => void }
interface TimelineProps {
  sessionId: string;
  highlightSeq?: number;
  jumpRevision?: number;
  onOpenDiff: (fileId: string, path: string) => void;
  onHandoff: (text: string) => void;
  /** 停靠区里只读对照：不显示"带到…"等操作 */
  compact?: boolean;
  navigationRef?: Ref<TimelineNavigation>;
}

const QuestionAnswerSurface = createContext<{ ids: ReadonlySet<string>; inside: boolean; focus: (questionId: string) => void } | undefined>(undefined);
const canMoveQuestion = (event: StoredEvent): boolean => {
  const data = event.data as EventData['question'];
  // Secret inputs, native forms and DSH foreground claims keep their original
  // mounted surface and state. Plain text/choice drafts already survive moves.
  return data.isSecret !== true && data.elicitation === undefined && data.dshQuestion === undefined;
};

function isComposing(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229;
}

function searchOwner(target: EventTarget | null): Element | undefined {
  const selector = '[data-timeline-scope]';
  const focused = (target instanceof Element ? target.closest(selector) : null)
    ?? document.activeElement?.closest(selector);
  const visible = (element: Element): boolean => element.getClientRects().length > 0
    && !element.closest('[inert], [hidden], [aria-hidden="true"]') && getComputedStyle(element).visibility !== 'hidden';
  if ([...document.querySelectorAll('[aria-modal="true"], [role="dialog"]')].some(visible)) return undefined;
  if (focused && visible(focused)) return focused;
  const main = [...document.querySelectorAll('[data-timeline-scope="main"]')].filter(visible);
  return main.length === 1 ? main[0] : undefined;
}

function useTurnKeys(turns: readonly TurnModel[]): readonly string[] {
  const previous = useRef<readonly string[]>([]);
  const keys = useMemo(() => {
    const ids = previous.current;
    if (ids.length === turns.length && ids.every((id, index) => id === turns[index]!.turnId)) return ids;
    return turns.map(turn => turn.turnId);
  }, [turns]);
  useLayoutEffect(() => { previous.current = keys; }, [keys]);
  return keys;
}

export function Timeline(props: TimelineProps): React.ReactElement {
  const turns = useTurns(props.sessionId);
  const history = store.isViewingConversationHistory(props.sessionId);
  const scope = JSON.stringify([props.sessionId, store.getSession(props.sessionId)?.conversation?.uuid, history]);
  // Each scope owns its virtualizer, measured DOM nodes and pending scroll work.
  // Keep the sequence boundary and rows in the same render snapshot. The
  // store publishes events before its next animation-frame notification.
  return <ScopedTimeline key={scope} {...props} turns={turns} events={store.getEvents(props.sessionId)} history={history} />;
}

function ScopedTimeline({ sessionId, highlightSeq, jumpRevision, onOpenDiff, onHandoff, compact = false, navigationRef, turns, events, history }:
  TimelineProps & { turns: TurnModel[]; events: StoredEvent[]; history: boolean }): React.ReactElement {
  const conversation = store.getSession(sessionId)?.conversation;
  const session = store.getSession(sessionId);
  const subagentActivities = useMemo(() => getSubagentViews(sessionId, history).activities, [sessionId, history, store.getSessionProjectionVersion(sessionId)]);
  const loading = store.isSessionHistoryLoading(sessionId);
  const incomplete = turns.filter(turn => turn.pending === undefined && ['starting', 'running', 'waiting'].includes(turn.state) && turn.observation !== 'lost');
  const executionTurnId = incomplete.at(-1)?.turnId;
  const ended = session?.status === 'idle' || session?.status === 'error';
  const syncText = loading
    ? store.connectionState === 'online' ? '正在加载对话记录…' : '连接恢复后继续加载对话记录…'
    : store.inputHistoryError(sessionId) ?? (!history && ended && incomplete.some(turn => turn.turnId === executionTurnId) ? '此轮结束记录尚未同步' : undefined);
  const hotCount = store.getHot(sessionId).length;
  const latestTurn = turns.at(-1);
  const newestInput = latestTurn?.pendingInputs?.at(-1)?.clientCommandId ?? latestTurn?.inputs?.at(-1)?.seq ?? latestTurn?.userSeq;
  const standalone = new Map<string, StoredEvent>();
  const pendingApprovals = new Map<string, StoredEvent>();
  for (const stored of store.getConversationEvents(sessionId, history)) {
    const event = stored.turnId === null ? presentClaudeOperationalEvent(stored) : stored;
    if (event.kind === 'notice' && ['slash.command', 'conversation_reset_projection_failed', 'system/informational'].includes((event.data as EventData['notice']).nativeType ?? '')) standalone.set(event.itemKey, event);
    if (event.kind === 'question') standalone.set(`question:${(event.data as EventData['question']).questionId}`, event);
    if (event.kind === 'approval.request') standalone.set(`approval:${(event.data as EventData['approval.request']).approvalId}`, event);
    if (event.kind === 'approval.request') pendingApprovals.set((event.data as EventData['approval.request']).approvalId, event);
    if (event.kind === 'approval.resolved') pendingApprovals.delete((event.data as EventData['approval.resolved']).approvalId);
    if (event.kind === 'approval.resolved' && store.getSession(sessionId)?.agent !== 'dsh') standalone.delete(`approval:${(event.data as EventData['approval.resolved']).approvalId}`);
  }
  const scrollRef = useRef<HTMLDivElement>(null);
  const scopeKey = JSON.stringify([sessionId, conversation?.uuid, history]);
  const activeScope = useRef(scopeKey);
  activeScope.current = scopeKey;
  const sizerRef = useRef<HTMLDivElement>(null);
  const prefixRef = useRef<HTMLDivElement>(null);
  const searchBarRef = useRef<HTMLDivElement>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  const following = useRef(true);
  const bottomFrame = useRef<number | undefined>(undefined);
  const restoreFrame = useRef<number | undefined>(undefined);
  const stickyScrollActive = useRef(false);
  const locating = useRef(false);
  const locatingFrame = useRef<number | undefined>(undefined);
  const interactionFrame = useRef<number | undefined>(undefined);
  const navigationGeneration = useRef(0);
  const bottomGeneration = useRef(0);
  const suppressResetLoad = useRef(false);
  const pointerScrollActive = useRef(false);
  const touchStartY = useRef<number | undefined>(undefined);
  const userScrollIntent = useRef<'up' | 'down' | 'jump' | undefined>(undefined);
  const userScrollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const wheelRemainder = useRef(0);
  const scrollAnchor = useRef<{ sessionId: string; turnId: string; offset: number; before: number } | undefined>(undefined);
  const committedTurns = useRef(turns);
  const lastTurnId = turns.at(-1)?.turnId;
  const previousContent = useRef({ sessionId, count: turns.length, hotCount, lastTurnId });
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const toggleTurn = useCallback((turnId: string) => setExpanded(previous => ({ ...previous, [turnId]: !previous[turnId] })), []);
  const [stickToBottom, setStickToBottom] = useState(true);
  const [unreadCount, setUnreadCount] = useState(0);
  const [approvalsOpen, setApprovalsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [selection, setSelection] = useState<{ turnId: string; index: number }>();
  const previousFocus = useRef<HTMLElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [answering, setAnswering] = useState<{ sessionId: string; questionId: string }>();
  const answerRef = useRef<HTMLDivElement>(null);
  const questionBarRef = useRef<HTMLDivElement>(null);
  const [unlocatedSeq, setUnlocatedSeq] = useState<number>();
  const editingQuestion = useCallback((): boolean => {
    const active = document.activeElement;
    return active instanceof HTMLElement && scrollRef.current?.contains(active) === true
      && active.closest('[data-testid="question-card"]') !== null;
  }, []);

  useLayoutEffect(() => {
    setExpanded({}); setStickToBottom(true); setUnreadCount(0);
    setSearchOpen(false); setSearchQuery(''); setSelection(undefined);
    scrollAnchor.current = undefined;
    if (userScrollTimer.current !== undefined) clearTimeout(userScrollTimer.current);
    userScrollIntent.current = undefined;
    pointerScrollActive.current = false;
    touchStartY.current = undefined;
    wheelRemainder.current = 0;
    following.current = true;
    stickyScrollActive.current = false;
    const area = scrollRef.current;
    if (area !== null) {
      suppressResetLoad.current = true;
      area.scrollTop = 0;
      requestAnimationFrame(() => { suppressResetLoad.current = false; });
    }
  }, [sessionId, conversation?.uuid, history]);

  useEffect(() => () => { if (userScrollTimer.current !== undefined) clearTimeout(userScrollTimer.current); }, []);

  useEffect(() => {
    const previous = previousContent.current;
    if (previous.sessionId !== sessionId) {
      previousContent.current = { sessionId, count: turns.length, hotCount, lastTurnId };
      return;
    }
    const added = (previous.lastTurnId !== lastTurnId ? Math.max(0, turns.length - previous.count) : 0)
      + Math.max(0, hotCount - previous.hotCount);
    previousContent.current = { sessionId, count: turns.length, hotCount, lastTurnId };
    if (!stickToBottom && added > 0) setUnreadCount(count => count + added);
  }, [lastTurnId, turns.length, hotCount, stickToBottom]);

  useEffect(() => {
    if (!performance.getEntriesByName('wdcc:first-turns').length && turns.length > 0) {
      performance.mark('wdcc:first-turns');
    }
  }, [turns.length]);

  const turnKeys = useTurnKeys(turns);
  const getTurnKey = useCallback((index: number) => turnKeys[index]!, [turnKeys]);
  const virtualizer = useVirtualizer({
    count: turns.length,
    getItemKey: getTurnKey,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 260,
    scrollMargin,
    overscan: 6,
  });
  const cancelStickyScroll = useCallback((): void => {
    if (!stickyScrollActive.current) return;
    stickyScrollActive.current = false;
    virtualizer.cancelScroll();
  }, [virtualizer]);
  useLayoutEffect(() => {
    stickyScrollActive.current = false;
    virtualizer.cancelScroll();
  }, [sessionId, conversation?.uuid, history, virtualizer]);
  useEffect(() => () => {
    stickyScrollActive.current = false;
    virtualizer.cancelScroll();
  }, [virtualizer]);

  const cancelBottom = useCallback(() => {
    bottomGeneration.current++;
    if (bottomFrame.current !== undefined) cancelAnimationFrame(bottomFrame.current);
    bottomFrame.current = undefined;
  }, []);
  const stopFollowing = useCallback(() => {
    following.current = false;
    cancelBottom();
    cancelStickyScroll();
    setStickToBottom(false);
  }, [cancelBottom, cancelStickyScroll]);
  const scheduleBottom = useCallback(() => {
    if (!following.current || bottomFrame.current !== undefined) return;
    const generation = bottomGeneration.current;
    bottomFrame.current = requestAnimationFrame(() => {
      bottomFrame.current = undefined;
      const area = scrollRef.current;
      if (generation !== bottomGeneration.current) return;
      if (area && following.current && !editingQuestion() && area.scrollHeight - area.clientHeight - area.scrollTop > 0.5) {
        area.scrollTop = area.scrollHeight;
      }
    });
  }, [editingQuestion]);

  useLayoutEffect(() => {
    const area = scrollRef.current!;
    const sizer = sizerRef.current!;
    const measure = (): void => {
      // Include padding and all normal-flow content above the absolute rows.
      setScrollMargin(sizer.getBoundingClientRect().top - area.getBoundingClientRect().top - area.clientTop + area.scrollTop);
      scheduleBottom();
    };
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    observer.observe(sizer);
    observer.observe(prefixRef.current!);
    if (searchBarRef.current) observer.observe(searchBarRef.current);
    measure();
    return () => { observer.disconnect(); cancelBottom(); };
  }, [searchOpen, scheduleBottom, cancelBottom]);

  const cancelRestore = useCallback(() => {
    virtualizer.cancelScroll();
    if (restoreFrame.current !== undefined) cancelAnimationFrame(restoreFrame.current);
    restoreFrame.current = undefined;
  }, [virtualizer]);
  const interruptScrollWork = useCallback(() => {
    navigationGeneration.current++;
    cancelBottom();
    cancelRestore();
    if (locatingFrame.current !== undefined) cancelAnimationFrame(locatingFrame.current);
    locatingFrame.current = undefined;
    if (interactionFrame.current !== undefined) cancelAnimationFrame(interactionFrame.current);
    interactionFrame.current = undefined;
    locating.current = false;
  }, [cancelBottom, cancelRestore]);
  const cancelNavigation = useCallback(() => {
    interruptScrollWork();
    scrollAnchor.current = undefined;
    userScrollIntent.current = undefined;
    if (userScrollTimer.current !== undefined) clearTimeout(userScrollTimer.current);
  }, [interruptScrollWork]);
  useLayoutEffect(() => cancelNavigation, [cancelNavigation]);
  const beginJump = useCallback(() => {
    cancelNavigation();
    userScrollIntent.current = 'jump';
    stopFollowing();
  }, [cancelNavigation, stopFollowing]);
  const jumpToLatest = useCallback(() => {
    cancelNavigation();
    wheelRemainder.current = 0;
    scrollAnchor.current = undefined;
    pointerScrollActive.current = false;
    following.current = true;
    setStickToBottom(true);
    setUnreadCount(0);
    userScrollIntent.current = 'jump';
    if (turns.length > 0) {
      stickyScrollActive.current = true;
      virtualizer.scrollToIndex(turns.length - 1, { align: 'end' });
    }
    scheduleBottom();
  }, [cancelNavigation, scheduleBottom, turns.length, virtualizer]);

  const readingPosition = useCallback((): ReadingPosition => {
    const top = scrollRef.current?.scrollTop ?? 0;
    // The DOM can still contain the old overscan range during a large wheel jump.
    const row = virtualizer.getVirtualItemForOffset(top);
    return { turnId: row && turnKeys[row.index], offset: row ? row.start - top : top, history };
  }, [turnKeys, virtualizer, history]);

  const restorePosition = useCallback((position: ReadingPosition) => {
    const generation = navigationGeneration.current;
    const index = position.turnId === undefined ? -1 : turnKeys.indexOf(position.turnId);
    if (index < 0) {
      if (position.turnId === undefined) virtualizer.scrollToOffset(position.offset);
      return;
    }
    virtualizer.scrollToIndex(index, { align: 'start' });
    let attempts = 0;
    const restore = (): void => {
      if (generation !== navigationGeneration.current) { restoreFrame.current = undefined; return; }
      const area = scrollRef.current;
      const row = area?.querySelector<HTMLElement>(`[data-index="${index}"]`);
      if (area && row) {
        virtualizer.cancelScroll();
        area.scrollTop += row.getBoundingClientRect().top - area.getBoundingClientRect().top - area.clientTop - position.offset;
      }
      if (++attempts < (row ? 3 : 8)) restoreFrame.current = requestAnimationFrame(restore);
      else restoreFrame.current = undefined;
    };
    restoreFrame.current = requestAnimationFrame(restore);
  }, [turnKeys, virtualizer]);

  useImperativeHandle(navigationRef, () => ({
    position: readingPosition,
    restore: position => { beginJump(); restorePosition(position); },
    latest: jumpToLatest,
  }), [readingPosition, beginJump, restorePosition, jumpToLatest]);

  useLayoutEffect(() => {
    committedTurns.current = turns;
  }, [turns]);

  useLayoutEffect(() => {
    const anchor = scrollAnchor.current;
    if (anchor === undefined || anchor.sessionId !== sessionId || store.historyBoundary(sessionId) === anchor.before) return;
    const index = committedTurns.current.findIndex(turn => turn.turnId === anchor.turnId);
    if (index < 0) { scrollAnchor.current = undefined; return; }
    cancelRestore();
    const generation = navigationGeneration.current;
    let attempts = 0;
    const restore = (): void => {
      if (generation !== navigationGeneration.current || scrollAnchor.current !== anchor) { restoreFrame.current = undefined; return; }
      const area = scrollRef.current;
      const row = [...area?.querySelectorAll<HTMLElement>('[data-index]') ?? []]
        .find(element => Number(element.dataset.index) === index);
      if (row !== undefined && area !== null) {
        area.scrollTop += row.getBoundingClientRect().top - area.getBoundingClientRect().top - anchor.offset;
        scrollAnchor.current = undefined;
        restoreFrame.current = undefined;
      } else if (attempts++ < 8) restoreFrame.current = requestAnimationFrame(restore);
      else { scrollAnchor.current = undefined; restoreFrame.current = undefined; }
    };
    if (!scrollRef.current?.querySelector(`[data-index="${index}"]`)) virtualizer.scrollToIndex(index, { align: 'start' });
    restoreFrame.current = requestAnimationFrame(restore);
  }, [cancelRestore, events, sessionId, turns, virtualizer]);

  const searchMatches = useMemo(() => searchTimelineTurns(turns, searchQuery), [turns, searchQuery]);
  const selectedIndex = searchMatches.findIndex(match => match.turnId === selection?.turnId);
  const matchCursor = selectedIndex >= 0 ? selectedIndex : Math.min(selection?.index ?? 0, searchMatches.length - 1);
  const jumpToMatch = useCallback((index: number) => {
    const match = searchMatches[index];
    if (match === undefined) return;
    beginJump();
    setSelection({ turnId: match.turnId, index });
    setExpanded(previous => ({ ...previous, [match.turnId]: true }));
    virtualizer.scrollToIndex(match.turnIndex, { align: 'center' });
  }, [searchMatches, virtualizer, beginJump]);
  const moveSearchMatch = (direction: -1 | 1): void => {
    if (searchMatches.length === 0) return;
    jumpToMatch((matchCursor + direction + searchMatches.length) % searchMatches.length);
  };

  // Only a new query needs an initial jump. Reindexing a selected turn after
  // a prepend, or receiving another delta, must not move the reader.
  useLayoutEffect(() => {
    if (searchOpen && !selection && searchMatches.length > 0) jumpToMatch(0);
  }, [searchOpen, selection, searchMatches.length, jumpToMatch]);

  const closeSearch = (): void => {
    setSearchOpen(false);
    setSearchQuery('');
    setSelection(undefined);
    const previous = previousFocus.current;
    previousFocus.current = null;
    (previous?.isConnected ? previous : scrollRef.current)?.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    if (searchOpen) searchInputRef.current?.focus({ preventScroll: true });
  }, [searchOpen]);
  useEffect(() => {
    const openSearch = (event: Event): void => {
      if (searchOwner(event.target) !== scrollRef.current) return;
      event.preventDefault();
      if (searchInputRef.current) {
        searchInputRef.current.focus({ preventScroll: true });
        return;
      }
      const active = document.activeElement;
      previousFocus.current = active instanceof HTMLElement && active !== document.body ? active : scrollRef.current;
      setSearchOpen(true);
    };
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || isComposing(event) || event.altKey || !(event.ctrlKey || event.metaKey)
        || event.key.toLowerCase() !== 'f') return;
      openSearch(event);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('wdcc:open-timeline-search', openSearch);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('wdcc:open-timeline-search', openSearch);
    };
  }, []);

  const targetEvent = highlightSeq === undefined ? undefined : events.find(event => event.seq === highlightSeq);
  const targetTurn = targetEvent === undefined ? -1 : turns.findIndex(turn => turn.turnId === targetEvent.turnId || turn.userSeq === targetEvent.seq);
  const standaloneTarget = targetEvent?.turnId === null && standalone.get(targetEvent.itemKey)?.seq === targetEvent.seq;
  const targetHasRow = standaloneTarget || targetEvent !== undefined && targetTurn >= 0 && (turns[targetTurn]?.userSeq === targetEvent.seq || turns[targetTurn]?.inputs?.some(input => input.seq === targetEvent.seq) || turns[targetTurn]?.steps.some(event => event.seq === targetEvent.seq));
  const targetTurnId = turns[targetTurn]?.turnId;
  const lastJump = useRef('');
  useLayoutEffect(() => {
    if (highlightSeq === undefined || targetEvent === undefined) return;
    const key = JSON.stringify([sessionId, highlightSeq, jumpRevision, targetTurn, targetHasRow, history]);
    if (lastJump.current === key) return;
    lastJump.current = key;
    setUnlocatedSeq(undefined);
    beginJump();
    locating.current = true;
    const generation = navigationGeneration.current;
    if (targetTurnId !== undefined && targetHasRow) {
      setExpanded(previous => ({ ...previous, [targetTurnId]: true }));
      virtualizer.scrollToIndex(targetTurn, { align: 'start' });
    }
    let attempts = 0;
    const focus = (): void => {
      if (generation !== navigationGeneration.current || userScrollIntent.current !== 'jump') {
        locating.current = false;
        locatingFrame.current = undefined;
        return;
      }
      const selector = targetHasRow ? `[data-event-seq="${highlightSeq}"]` : '[data-testid="trajectory-event-detail"]';
      const element = scrollRef.current?.querySelector<HTMLElement>(selector);
      if (element) {
        element.scrollIntoView({ block: 'center' });
        element.focus({ preventScroll: true });
        locating.current = false;
        locatingFrame.current = undefined;
      }
      else if (attempts++ < 30) locatingFrame.current = requestAnimationFrame(focus);
      else { locating.current = false; locatingFrame.current = undefined; setUnlocatedSeq(highlightSeq); }
    };
    locatingFrame.current = requestAnimationFrame(focus);
    return () => {
      if (locatingFrame.current !== undefined) cancelAnimationFrame(locatingFrame.current);
      locatingFrame.current = undefined;
      if (generation === navigationGeneration.current) locating.current = false;
    };
    // A prepend changes the numeric index without requesting a new jump.
  }, [highlightSeq, jumpRevision, targetEvent?.seq, targetTurnId, targetHasRow, beginJump, virtualizer]);
  useEffect(() => {
    if (unlocatedSeq === undefined || unlocatedSeq !== highlightSeq) return;
    const element = scrollRef.current?.querySelector<HTMLElement>('[data-testid="trajectory-event-detail"]');
    element?.scrollIntoView({ block: 'center' }); element?.focus({ preventScroll: true });
  }, [unlocatedSeq, highlightSeq]);
  useSyncExternalStore(subscribeQuestionDrafts, questionDraftVersion);
  const questions = latestQuestions(store.getConversationEvents(sessionId, history));
  const pendingQuestions = questions.filter(needsQuestionAnswer);
  const answeringQuestion = !history && answering?.sessionId === sessionId
    ? questions.find(event => (event.data as EventData['question']).questionId === answering.questionId) : undefined;
  const answeringData = answeringQuestion?.data as EventData['question'] | undefined;
  const answeringGroup = answeringQuestion === undefined ? [] : answeringData?.groupId === undefined ? [answeringQuestion]
    : questions.filter(event => canMoveQuestion(event) && event.turnId === answeringQuestion.turnId && (event.data as EventData['question']).groupId === answeringData.groupId);
  const answerIds = new Set(answeringGroup.map(event => (event.data as EventData['question']).questionId));
  const focusAnswer = (questionId: string): void => {
    interruptScrollWork();
    userScrollIntent.current = 'jump';
    stopFollowing();
    const question = questions.find(event => (event.data as EventData['question']).questionId === questionId);
    if (question === undefined) return;
    if (!canMoveQuestion(question)) {
      setAnswering(undefined);
      const generation = navigationGeneration.current;
      interactionFrame.current = requestAnimationFrame(() => {
        interactionFrame.current = undefined;
        if (generation === navigationGeneration.current) goToQuestion(question);
      });
      return;
    }
    setAnswering({ sessionId, questionId });
    const generation = navigationGeneration.current;
    interactionFrame.current = requestAnimationFrame(() => {
      interactionFrame.current = undefined;
      if (generation !== navigationGeneration.current) return;
      const card = [...answerRef.current?.querySelectorAll<HTMLElement>('[data-question-id]') ?? []].find(element => element.dataset.questionId === questionId);
      card?.scrollIntoView({ block: 'nearest' });
      // Keep focus on the original card/controls, without sending a message or
      // claiming native foreground waiting just by opening the answer surface.
      card?.focus({ preventScroll: true });
    });
  };
  const latestVisibleTurnId = executionTurnId ?? turns.findLast(turn => turn.pending === undefined)?.turnId;
  const latestSteer = store.getConversationEvents(sessionId, history).findLast(event => event.turnId === latestVisibleTurnId && event.kind === 'user.message' && (event.data as EventData['user.message']).intent === 'steer');
  const goToQuestion = (question: StoredEvent): void => {
    const questionId = (question.data as EventData['question']).questionId;
    beginJump();
    const index = turns.findIndex(turn => turn.turnId === question.turnId);
    if (index >= 0) virtualizer.scrollToIndex(index, { align: 'start' });
    const generation = navigationGeneration.current;
    let attempts = 0;
    const focus = (): void => {
      if (generation !== navigationGeneration.current) { interactionFrame.current = undefined; return; }
      if (focusQuestion(scrollRef.current, questionId)) interactionFrame.current = undefined;
      else if (attempts++ < 15) interactionFrame.current = requestAnimationFrame(focus);
      else interactionFrame.current = undefined;
    };
    interactionFrame.current = requestAnimationFrame(focus);
  };

  useEffect(() => {
    if (!stickToBottom || editingQuestion()) {
      cancelStickyScroll();
      return;
    }
    if (!locating.current && turns.length > 0) {
      stickyScrollActive.current = true;
      virtualizer.scrollToIndex(turns.length - 1, { align: 'end' });
    }
  }, [sessionId, conversation?.uuid, history, turns.length, hotCount, stickToBottom, virtualizer, cancelStickyScroll]);

  useEffect(() => {
    if (!stickToBottom || locating.current || editingQuestion() || newestInput === undefined) return;
    scheduleBottom();
  }, [conversation?.uuid, history, newestInput, scheduleBottom, sessionId, stickToBottom]);

  const markUserScrollIntent = (direction: 'up' | 'down'): void => {
    cancelStickyScroll();
    interruptScrollWork();
    if (direction === 'up') stopFollowing();
    else scrollAnchor.current = undefined;
    userScrollIntent.current = direction;
    if (userScrollTimer.current !== undefined) clearTimeout(userScrollTimer.current);
    userScrollTimer.current = setTimeout(() => { userScrollIntent.current = undefined; }, 180);
    // A jump can land exactly at the top. Another upward gesture there does
    // not produce a scroll event, but should still request the older page.
    if (direction === 'up' && scrollRef.current?.scrollTop === 0) onScroll();
  };

  const requestOlder = (area: HTMLDivElement, retry = false): void => {
    if (suppressResetLoad.current || locating.current || scrollAnchor.current || (!retry && area.scrollTop > 160)) return;
    const phase = store.getOlderHistoryState(sessionId).phase;
    if (phase !== (retry ? 'error' : 'idle')) return;
    const before = store.historyBoundary(sessionId);
    if (before === undefined || before <= 1) return;
    stopFollowing();
    // A wheel gesture can travel beyond the whole rendered window. Carry
    // that intent across one extra page, never drain the entire history.
    const travel = wheelRemainder.current;
    wheelRemainder.current = 0;
    if (!retry && travel >= area.scrollHeight && area.scrollHeight > 0) {
      const scope = activeScope.current;
      const height = area.scrollHeight;
      const generation = navigationGeneration.current;
      void store.loadOlder(sessionId).then(loaded => {
        if (!loaded) return;
        restoreFrame.current = requestAnimationFrame(() => {
          restoreFrame.current = undefined;
          if (generation !== navigationGeneration.current || activeScope.current !== scope || scrollRef.current !== area || area.scrollTop > 0) return;
          const next = store.historyBoundary(sessionId);
          if (next !== undefined && next > 1 && next < before && travel > area.scrollHeight - height) void store.loadOlder(sessionId);
        });
      });
      return;
    }
    const top = area.getBoundingClientRect().top;
    const first = [...area.querySelectorAll<HTMLElement>('[data-index]')].find(row => row.getBoundingClientRect().bottom > top);
    const turn = first && committedTurns.current[Number(first.dataset.index)];
    const anchor = first && turn ? { sessionId, turnId: turn.turnId, offset: first.getBoundingClientRect().top - top, before } : undefined;
    scrollAnchor.current = anchor;
    void store.loadOlder(sessionId).then(loaded => {
      if (!loaded && scrollAnchor.current === anchor) scrollAnchor.current = undefined;
    });
  };

  const onScroll = (): void => {
    const element = scrollRef.current;
    if (element === null) return;
    const distance = element.scrollHeight - element.scrollTop - element.clientHeight;
    const userScroll = pointerScrollActive.current || userScrollIntent.current === 'up' || userScrollIntent.current === 'down';
    if (userScroll && !locating.current) {
      const atBottom = !editingQuestion() && distance < 80;
      setStickToBottom(atBottom);
      if (atBottom) {
        following.current = true;
        setUnreadCount(0);
      } else {
        following.current = false;
      }
    }
    if (userScroll) {
      if (element.scrollTop > 160 && store.getOlderHistoryState(sessionId).phase === 'loading') scrollAnchor.current = undefined;
      if (distance > 80) requestOlder(element);
    }
  };

  return (
    <MarkdownSession.Provider value={sessionId}><MarkdownWorkspace.Provider value={store.getSession(sessionId)?.workspaceId}>
    {syncText === undefined ? null : <div className="history-sync-status" role="status" data-testid="history-sync-status">
      {loading ? <Spinner size={14} /> : null}{syncText}
      {!loading ? <button type="button" className="btn small ghost" onClick={() => void store.ensureSession(sessionId)}>重新加载记录</button> : null}
    </div>}
    {session?.historyProjection?.excludedTurnIds.length ? <div className="history-sync-status" role="status">
      <span>{history ? '正在查看已从原生对话移除的 Web 记录。' : '当前对话使用回退后的原生历史；文件和外部操作未回滚。'}</span>
      <button type="button" className="btn small ghost" onClick={() => store.viewConversationHistory(sessionId, !history)}>{history ? '返回当前对话' : '查看回退前记录'}</button>
    </div> : null}
    {latestSteer === undefined || history ? null : <div className="latest-steer" data-testid="latest-steer">
      <span>最近补充：{(latestSteer.data as EventData['user.message']).text}</span>
      <button type="button" className="btn small ghost" onClick={() => {
        beginJump();
        const index = turns.findIndex(turn => turn.turnId === latestSteer.turnId);
        if (index >= 0) virtualizer.scrollToIndex(index, { align: 'start' });
        const generation = navigationGeneration.current;
        let attempts = 0;
        const focus = (): void => {
          if (generation !== navigationGeneration.current) { interactionFrame.current = undefined; return; }
          const element = scrollRef.current?.querySelector<HTMLElement>(`[data-event-seq="${latestSteer.seq}"]`);
          if (element !== undefined && element !== null) {
            element.scrollIntoView({ block: 'center' }); element.focus({ preventScroll: true }); interactionFrame.current = undefined;
          } else if (attempts++ < 15) interactionFrame.current = requestAnimationFrame(focus);
          else interactionFrame.current = undefined;
        };
        interactionFrame.current = requestAnimationFrame(focus);
      }}>定位补充位置</button>
    </div>}
    {pendingApprovals.size > 0 && !history ? <div className="question-pending-bar" data-testid="approval-pending-bar">
      <span>{pendingApprovals.size} 个审批待处理</span>
      <button type="button" className="btn" aria-expanded={approvalsOpen} onClick={() => setApprovalsOpen(!approvalsOpen)}>
        {approvalsOpen ? '收起待审批' : '查看待审批'}
      </button>
    </div> : null}
    {pendingApprovals.size > 0 && approvalsOpen && !history ? <div role="region" aria-label="待处理审批" className="pending-approval-panel">
      {[...pendingApprovals.values()].map(event => <ApprovalCard key={event.itemKey} event={event} data={event.data as EventData['approval.request']} />)}
    </div> : null}
    {pendingQuestions.length && !history ? <div ref={questionBarRef} className="question-pending-bar" data-testid="question-pending-bar">
      <span>{pendingQuestions.length} 个问题待回答</span>
      <button type="button" className="btn" aria-expanded={answeringQuestion !== undefined}
        onClick={() => focusAnswer((pendingQuestions[0]!.data as EventData['question']).questionId)}>在这里回答</button>
    </div> : null}
    <QuestionAnswerSurface.Provider value={{ ids: answerIds, inside: false, focus: focusAnswer }}>
    <div className="timeline" ref={scrollRef} onScroll={onScroll} tabIndex={0} data-timeline-scope={compact ? 'compact' : 'main'}
      onWheel={event => {
        if (event.deltaY === 0) return;
        markUserScrollIntent(event.deltaY < 0 ? 'up' : 'down');
        wheelRemainder.current = Math.max(0, -event.deltaY - event.currentTarget.scrollTop);
        if (event.deltaY < 0) requestOlder(event.currentTarget);
        const area = scrollRef.current;
        if (area !== null && area.scrollHeight - area.scrollTop - area.clientHeight > 80) setStickToBottom(false);
      }}
      onTouchStart={event => { touchStartY.current = event.touches[0]?.clientY; }}
      onTouchMove={event => {
        const y = event.touches[0]?.clientY;
        if (y !== undefined && touchStartY.current !== undefined && y !== touchStartY.current) {
          markUserScrollIntent(y > touchStartY.current ? 'up' : 'down');
          if (y > touchStartY.current) requestOlder(event.currentTarget);
          touchStartY.current = y;
        }
      }}
      onPointerDown={event => {
        const area = event.currentTarget;
        if (event.clientX >= area.getBoundingClientRect().right - (area.offsetWidth - area.clientWidth)) {
          pointerScrollActive.current = true;
          markUserScrollIntent('up');
        }
      }}
      onPointerUp={() => { pointerScrollActive.current = false; }}
      onPointerCancel={() => { pointerScrollActive.current = false; }}
      onKeyDown={event => {
        const target = event.target;
        if (isComposing(event.nativeEvent) || !(target instanceof HTMLElement)
          || target.closest('button,input,textarea,select,[contenteditable="true"]')) return;
        if (['ArrowUp', 'PageUp', 'Home'].includes(event.key) || (event.key === ' ' && event.shiftKey)) markUserScrollIntent('up');
        else if (['ArrowDown', 'PageDown', 'End', ' '].includes(event.key)) markUserScrollIntent('down');
      }}
      onMouseDownCapture={event => {
        if (event.target instanceof HTMLElement && event.target.closest('[data-testid="question-card"]') !== null) {
          beginJump();
        }
      }}
      onFocusCapture={() => { if (editingQuestion()) beginJump(); }} data-testid="timeline">
      {searchOpen ? <div ref={searchBarRef} className="timeline-search-bar" role="search" onKeyDown={event => {
        if (event.key === 'Escape' && !isComposing(event.nativeEvent)) { event.preventDefault(); closeSearch(); }
      }}>
        <input ref={searchInputRef} className="text-input timeline-search-input" type="search" aria-label="在当前对话中搜索"
          placeholder="搜索当前对话… (Enter 下一个)" value={searchQuery}
          onChange={event => { setSearchQuery(event.target.value); setSelection(undefined); }}
          onKeyDown={event => {
            if (event.key === 'Enter' && !isComposing(event.nativeEvent)) { event.preventDefault(); moveSearchMatch(event.shiftKey ? -1 : 1); }
          }} />
        <span className="timeline-search-count" role="status">{searchMatches.length === 0 ? '0 / 0' : (matchCursor + 1) + ' / ' + searchMatches.length}{searchMatches.length > 0 ? ' · ' + totalMatchCount(searchMatches) + ' 处' : ''}</span>
        <div className="timeline-search-actions">
          <button type="button" className="btn small ghost" aria-label="上一个匹配项" title="上一个（Shift+Enter）" disabled={searchMatches.length === 0} onClick={() => moveSearchMatch(-1)}><Icon name="chevronUp" /></button>
          <button type="button" className="btn small ghost" aria-label="下一个匹配项" title="下一个（Enter）" disabled={searchMatches.length === 0} onClick={() => moveSearchMatch(1)}><Icon name="chevronDown" /></button>
          <button type="button" className="btn small ghost" aria-label="关闭搜索" title="关闭（Escape）" onClick={closeSearch}><Icon name="x" /></button>
        </div>
      </div> : null}
      <div ref={prefixRef}>
        {targetEvent !== undefined && (!targetHasRow || unlocatedSeq === highlightSeq) ? <div className="timeline-inner trajectory-event-detail highlight" tabIndex={-1} data-testid="trajectory-event-detail">
          <p>事件 {targetEvent.seq} · {targetEvent.kind}：{targetHasRow ? '尚未在对话中定位到此记录' : '此记录没有独立的对话卡片'}，原始内容如下。</p>
          <pre>{JSON.stringify(targetEvent.data, null, 2)}</pre>
          <Link to="/settings/native-events" search={{ sessionId }}>查看原生记录</Link>
        </div> : null}
        <OlderHistoryRecovery sessionId={sessionId} retry={() => { if (scrollRef.current) requestOlder(scrollRef.current, true); }} />
        {store.pendingApprovalError(sessionId) ? <div role="status" className="timeline-inner">
          {store.pendingApprovalError(sessionId)}
          <button type="button" className="btn" onClick={() => void store.discoverPendingApprovals(sessionId)}>重新核对待审批</button>
        </div> : null}
        {!history ? <NativeTerminalResults sessionId={sessionId} /> : null}
        {!history ? store.getCompletedProjection(sessionId).filter(item => item.turnId === null).map(item =>
          <div className="timeline-inner" key={item.projectionId}><RecoveredCompletionCard item={item} /></div>) : null}
        {!history ? store.getHot(sessionId).filter(item => item.turnId === null && item.observation?.state === 'lost').map(item =>
          <div className="timeline-inner" key={item.itemKey}><RecoveredHotItem item={item as LiveItem} /></div>) : null}
        {conversation !== undefined ? <div className="timeline-inner" role="status" data-testid="conversation-boundary">
          <span>{history ? `此前对话${conversation.previousTitle ? ` · ${conversation.previousTitle}` : ''}（只读）` : '当前对话'}</span>
          <button type="button" className="btn ghost" onClick={() => store.viewConversationHistory(sessionId, !history)}>
            {history ? '返回当前对话' : '查看此前对话'}
          </button>
        </div> : null}
        {[...standalone.values()].filter(event => event.turnId === null).map(event => <div key={event.itemKey} className="timeline-inner">
          {event.kind === 'notice' ? <StepRow event={event} highlight={event.seq === highlightSeq} onOpenDiff={onOpenDiff} /> : event.kind === 'question' ? <QuestionCard event={event} data={event.data as EventData['question']} /> : <ApprovalCard event={event} data={event.data as EventData['approval.request']} />}
        </div>)}
      </div>
      <div ref={sizerRef} className="timeline-inner" style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
        {virtualizer.getVirtualItems().map((item) => {
          const turn = turns[item.index];
          if (turn === undefined) return null;
          const isLast = item.index === turns.length - 1;
          const isExpanded = expanded[turn.turnId] ?? false;
          return (
            <div
              key={item.key}
              data-index={item.index}
              ref={virtualizer.measureElement}
              style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${item.start - scrollMargin}px)` }}
            >
              <MemoTurnView
                sessionId={sessionId}
                turn={turn}
                subagents={subagentActivities.get(turn.turnId) ?? NO_SUBAGENT_ACTIVITIES}
                expanded={isExpanded}
                isLast={isLast}
                executionConfirmed={!history && !loading && !ended && turn.turnId === executionTurnId}
                loading={loading}
                compact={compact}
                onToggle={toggleTurn}
                highlightSeq={highlightSeq}
                onOpenDiff={onOpenDiff}
                onHandoff={onHandoff}
              />
            </div>
          );
        })}
      </div>
      {!stickToBottom && !editingQuestion() ? <div className="timeline-jump-wrap">
        <button type="button" className="timeline-jump-bottom btn" aria-label={unreadCount > 0 ? '回到底部，' + unreadCount + ' 条新内容' : '回到底部'}
          onClick={jumpToLatest}>
          <Icon name="chevronDown" size={14} /> 回到底部{unreadCount > 0 ? '（' + unreadCount + '）' : ''}
        </button>
      </div> : null}
    </div>
    </QuestionAnswerSurface.Provider>
    {answeringQuestion === undefined ? null : <section className="question-answer-surface" aria-label="回答问题" data-testid="question-answer-surface">
      <div className="question-answer-heading">
        <strong>回答问题</strong>
        <button type="button" className="btn ghost" onClick={() => {
          setAnswering(undefined);
          interruptScrollWork();
          const generation = navigationGeneration.current;
          interactionFrame.current = requestAnimationFrame(() => {
            interactionFrame.current = undefined;
            if (generation === navigationGeneration.current) questionBarRef.current?.querySelector<HTMLElement>('button')?.focus();
          });
        }}>收起回答区</button>
      </div>
      {pendingQuestions.length > 1 ? <nav className="question-answer-navigation" aria-label="待回答问题">{pendingQuestions.map((event, index) => {
        const data = event.data as EventData['question'];
        return <button type="button" className="btn small" key={data.questionId} aria-current={data.questionId === answering?.questionId ? 'true' : undefined}
          onClick={() => focusAnswer(data.questionId)}>问题 {index + 1}</button>;
      })}</nav> : null}
      <div ref={answerRef} className="question-answer-body">
        <QuestionAnswerSurface.Provider value={{ ids: answerIds, inside: true, focus: focusAnswer }}>
          {answeringGroup.map(event => <QuestionCard key={`${sessionId}:${(event.data as EventData['question']).questionId}`} event={event} data={event.data as EventData['question']} />)}
        </QuestionAnswerSurface.Provider>
        <button type="button" className="btn ghost" onClick={() => {
          setAnswering(undefined);
          interruptScrollWork();
          const generation = navigationGeneration.current;
          interactionFrame.current = requestAnimationFrame(() => {
            interactionFrame.current = undefined;
            if (generation === navigationGeneration.current) goToQuestion(answeringQuestion);
          });
        }}>查看问题原位置</button>
      </div>
    </section>}
    </MarkdownWorkspace.Provider></MarkdownSession.Provider>
  );
}

const INTERACTIVE_KINDS = new Set(['approval.request', 'question']);

function TurnView({
  sessionId,
  turn,
  subagents,
  expanded,
  isLast,
  executionConfirmed,
  loading,
  compact,
  onToggle,
  highlightSeq,
  onOpenDiff,
  onHandoff,
}: {
  sessionId: string;
  turn: TurnModel;
  subagents: readonly SubagentActivityEntry[];
  expanded: boolean;
  isLast: boolean;
  executionConfirmed: boolean;
  loading: boolean;
  compact: boolean;
  onToggle: (turnId: string) => void;
  highlightSeq?: number;
  onOpenDiff: (fileId: string, path: string) => void;
  onHandoff: (text: string) => void;
}): React.ReactElement {
  const [cancelError, setCancelError] = useState('');
  const user = turn.user;
  const running = turn.state === 'starting' || turn.state === 'running' || turn.state === 'waiting';
  const observationLost = turn.observation === 'lost';
  const continued = turn.events.some(event => event.kind === 'notice' && (event.data as EventData['notice']).nativeType === 'continued-after-loss');
  const antigravity = store.getSession(sessionId)?.agent === 'antigravity';
  const executorFailure = antigravity && antigravityExecutorError(turn.answer.at(-1)?.text);
  const steps = turn.steps;
  const reviewTexts = new Set(steps.flatMap(event => {
    const review = codexReviewItem(event); return review?.phase === 'finished' ? [review.text] : [];
  }));
  // Codex emits both the formatted mode result and the same agent message.
  // Retain both source events and display that exact native text once.
  const reviewCopy = (data: EventData['assistant.message']) =>
    (data.nativePhase === undefined || data.nativePhase === 'final_answer') && reviewTexts.has(data.text);
  const visibleSteps = steps.filter(event => event.kind !== 'structured.output' && (event.kind !== 'assistant.message' || !reviewCopy(event.data as EventData['assistant.message'])));
  const answerKeys = new Set(turn.answer.map((answer) => answer.itemKey));
  for (const output of turn.structuredOutputs ?? []) answerKeys.add(output.itemKey);
  const completion = turn.completed?.data as EventData['turn.completed'] | undefined;
  const deliveryAnswerKeys = new Set(completion?.answerItemKeys);
  const changes = turn.changes.map((change) => ({ ...change, ...(change.diffFileId === undefined ? {} : { fileId: change.diffFileId }) }));
  // Keep native unfinished steps readable once history is loaded. A stale
  // partial cache must not expand every process row while catching up.
  const showAll = running && !loading && !continued || expanded;
  const claude = store.getSession(sessionId)?.agent === 'claude-code';
  const displayedSteps = showAll ? visibleSteps : visibleSteps.filter(event => INTERACTIVE_KINDS.has(event.kind) || event.kind === 'error' || answerKeys.has(event.itemKey)
    || (event.kind === 'notice' && (event.data as EventData['notice']).nativeType === 'system/informational')
    || failedFileOperation(event) || codexReviewItem(event)?.phase === 'finished');
  const displayedLive = turn.live.filter(item => item.kind !== 'assistant.message' || !reviewCopy(item.data as EventData['assistant.message']));
  const waitingOnUser = turn.activity?.kind === 'waiting';
  const primaryIsSteer = store.getEvents(sessionId).find(event => event.seq === turn.userSeq)?.data as EventData['user.message'] | undefined;
  const additionalInputs = primaryIsSteer?.intent === 'steer'
    ? [{ ...turn.user, seq: turn.userSeq!, intent: 'steer' as const }, ...(turn.inputs?.slice(1) ?? [])]
    : turn.inputs?.slice(1) ?? [];
  const visibleUser = primaryIsSteer?.intent === 'steer' ? undefined : user;
  const firstPositions = new Map<string, number>();
  for (const event of store.getConversationEvents(sessionId)) {
    if (event.turnId === turn.turnId && !firstPositions.has(event.itemKey)) firstPositions.set(event.itemKey, event.seq);
  }
  const mergedRows = [...displayedSteps.map(event => ({ seq: firstPositions.get(event.itemKey) ?? event.seq, event })), ...additionalInputs.map(input => ({ seq: input.seq, input }))].sort((a, b) => a.seq - b.seq);
  const finalText = turn.answer.filter(answer => !antigravity || !antigravityExecutorError(answer.text)).map(answer => answer.text).join('\n');

  const headLabel =
    !['completed', 'interrupted', 'failed'].includes(turn.state)
      ? ''
      : `${executorFailure ? '上游请求失败' : turn.state === 'interrupted' ? '已中断' : turn.state === 'failed' ? '出错' : '已完成'}${turn.durationMs === undefined ? '' : `，用时 ${duration(turn.durationMs)}`}`;

  return (
    <section className={`turn ${running && !observationLost ? 'turn-running' : ''}${highlightSeq === turn.userSeq ? ' highlight' : ''}`} tabIndex={-1} data-event-seq={primaryIsSteer?.intent === 'steer' ? undefined : turn.userSeq} id={turn.userSeq === undefined || primaryIsSteer?.intent === 'steer' ? undefined : `e-${turn.userSeq}`}>
      {visibleUser !== undefined && (turn.pending !== undefined || user.text !== '' || (user.images?.length ?? 0) > 0 || user.contentParts?.parts.some(part => part.type !== 'text')) ? (
        <div className="user-message" data-testid="user-message">
          <div className="user-bubble">
            <Markdown text={displayCodexAsyncReply(user.text)} />
            <InputAttachments contentParts={user.contentParts} images={user.images} />
          </div>
          <div className="user-meta">
            {turn.pending !== undefined || turn.commandState !== undefined ? <span className="outbox-status">{outboxLabel(turn.pending?.status ?? turn.commandState ?? 'pending')}</span> : null}
            {turn.pending?.status === 'queued' ? <button type="button" className="btn" onClick={() => { void store.cancelQueued(sessionId, turn.pending?.clientCommandId ?? '').catch(error => setCancelError(String(error))); }}>取消排队</button> : null}
            {turn.pending?.status === 'queued' ? <QueuedMessageRecall sessionId={sessionId} commandId={turn.pending.clientCommandId} /> : null}
            {turn.pending?.status === 'queued' ? ([-1, 1] as const).map(direction => <button type="button" className="btn" key={direction}
              disabled={!store.canMoveQueuedInput(sessionId, turn.pending!.clientCommandId, direction)}
              onClick={() => void store.moveQueuedInput(sessionId, turn.pending!.clientCommandId, direction).then(() => setCancelError('')).catch(error => setCancelError(String(error)))}>
              {direction === -1 ? '提前一位' : '延后一位'}
            </button>) : null}
            {turn.pending?.status === 'queued' && turn.pending.error !== undefined ? <button type="button" className="btn" onClick={() => void api.retryQueuedInput(sessionId, turn.pending!.clientCommandId).then(() => store.refreshQueue(sessionId)).catch(error => setCancelError(String(error)))}>重新核对附件并发送</button> : null}
            {turn.pending?.status === 'uncertain' || turn.commandState === 'uncertain' ? <Link to="/settings/native-events" search={{ sessionId }} className="btn">核对原生执行</Link> : null}
            <span>{new Date(user.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</span>
            {store.canRecoverFailedInput(turn.pending?.clientCommandId ?? user.commandId) ? <button type="button" className="btn" onClick={() => {
              try { store.recoverFailedInput(sessionId, turn.pending?.clientCommandId ?? user.commandId ?? ''); setCancelError(''); } catch (error) { setCancelError(String(error)); }
            }}>放回输入框</button> : null}
          </div>
          {cancelError ? <p role="alert">{cancelError}</p> : null}
          {turn.pending?.error !== undefined ? <p role="alert">{turn.pending.error}</p> : null}
        </div>
      ) : null}


      {turn.pending !== undefined ? null : (
        <div className="turn-header">
          {continued ? <button type="button" className="turn-title" onClick={() => onToggle(turn.turnId)} aria-expanded={expanded}>上轮结果未知，已允许继续 · {expanded ? '收起过程' : '查看过程'}</button>
            : observationLost ? <span className="turn-title" data-testid="turn-observation-lost">观测已丢失，原生结果待核对</span> : running && !executionConfirmed ? (
            <button type="button" className="turn-title" onClick={() => onToggle(turn.turnId)} aria-expanded={expanded}>
              {loading ? '正在加载此轮记录…' : '此轮结束记录尚未同步'}
              <Icon name={expanded ? 'chevronUp' : 'chevronDown'} size={14} strokeWidth={2} />
            </button>
          ) : running ? (
            waitingOnUser ? (
              <span className="turn-title waiting" data-testid="turn-waiting">
                <Icon name="shield" size={14} />
                等你处理
              </span>
            ) : (
              <span className="turn-title running">
                <Spinner size={14} />
                <span className="shimmer">运行中…</span>
              </span>
            )
          ) : !running ? (
            <button type="button" className="turn-title" onClick={() => onToggle(turn.turnId)} aria-expanded={expanded}>
              {headLabel}
              <Icon name={expanded ? 'chevronUp' : 'chevronDown'} size={14} strokeWidth={2} />
            </button>
          ) : null}
          <div className="turn-divider" />
        </div>
      )}

      <div className="turn-body">
        <SubagentActivity sessionId={sessionId} entries={subagents} />
        {!showAll && !running && steps.some((event) => !answerKeys.has(event.itemKey) && !INTERACTIVE_KINDS.has(event.kind)) ? (
          <button type="button" className="turn-summary" onClick={() => onToggle(turn.turnId)}>
            <Icon name="listChecks" size={15} />
            {summaryLabel(turn)}
          </button>
        ) : null}

        {claude ? <>
          {additionalInputs.map(input => <AdditionalInput key={input.seq} sessionId={sessionId} input={input} highlight={highlightSeq === input.seq} />)}
          <ClaudeBlockRows events={displayedSteps} live={displayedLive} sessionId={sessionId} deliveryAnswerKeys={deliveryAnswerKeys} highlightSeq={highlightSeq} onOpenDiff={onOpenDiff} />
        </> : <>{mergedRows.map(row => 'input' in row
          ? <AdditionalInput key={`input-${row.seq}`} sessionId={sessionId} input={row.input!} highlight={highlightSeq === row.seq} />
          : <ErrorBoundary key={`${row.event!.itemKey}-${row.event!.seq}`} label="timeline-item"><StepRow event={row.event!} deliveryEligible={deliveryAnswerKeys.has(row.event!.itemKey)} highlight={highlightSeq === row.event!.seq} onOpenDiff={onOpenDiff} /></ErrorBoundary>)}
          {displayedLive.map(item => <HotRow key={item.itemKey} sessionId={sessionId} item={item} />)}
        </>}
        {turn.pendingInputs?.map(input => <AdditionalInput key={input.clientCommandId} sessionId={sessionId} input={input} />)}

        {turn.recovered?.map(item => <RecoveredCompletionCard key={item.projectionId} item={item} />)}

        {turn.structuredOutputs?.map(output => <ClaudeStructuredOutput key={output.itemKey} output={output} />)}

        {!running && changes.length > 0 ? <ChangesCard changes={changes} onOpenDiff={onOpenDiff} /> : null}

        {!running ? (
          <div className="turn-footer">
            {!compact && finalText !== '' ? (
              <>
                <CopyAnswerButton text={finalText} />
                <button type="button" className="btn ghost" onClick={() => onHandoff(finalText)} title="把这条回答带到另一个会话">
                  <Icon name="forward" size={15} />
                  带到…
                </button>
              </>
            ) : null}
            {turn.state !== 'completed' ? (
              <span className={`turn-status ${turn.state}`}>{turn.state === 'interrupted' ? '已中断' : '出错'}</span>
            ) : null}
            {turn.usage !== undefined ? <span className="meta">{formatUsageData(turn.usage)}</span> : null}
            {isLast && turn.endedAt !== undefined ? (
              <span className="meta">{new Date(turn.endedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</span>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}

// Scroll and measurement updates should not rebuild unchanged answer/Markdown trees.
const MemoTurnView = memo(TurnView);

function ClaudeBlockRows({ events, live, sessionId, deliveryAnswerKeys, highlightSeq, onOpenDiff }: {
  events: StoredEvent[]; live: LiveItem[]; sessionId: string; deliveryAnswerKeys: ReadonlySet<string>; highlightSeq?: number; onOpenDiff: (fileId: string, path: string) => void;
}): React.ReactElement {
  const rows = orderClaudeBlocks([
    ...events.map(event => ({ data: event.data, event, live: undefined })),
    ...live.map(item => ({ data: item.data, event: undefined, live: item })),
  ]);
  return <>{rows.map(row => row.event === undefined
    ? <HotRow key={row.live!.itemKey} sessionId={sessionId} item={row.live!} />
    : <ErrorBoundary key={`${row.event.itemKey}-${row.event.seq}`} label="timeline-item">
      <StepRow event={row.event} deliveryEligible={deliveryAnswerKeys.has(row.event.itemKey)} highlight={highlightSeq === row.event.seq} onOpenDiff={onOpenDiff} />
    </ErrorBoundary>)}</>;
}

function summaryLabel(turn: ProtocolTurnView): string {
  const { commands, reads, edits, tools } = turn.summary;
  const parts: string[] = [];
  if (turn.steps.some(step => codexReviewItem(step) !== undefined)) parts.push('原生 Review');
  if (turn.plan !== undefined || turn.steps.some(step => nativePlanText(step) !== undefined)) parts.push('更新了计划');
  if (turn.goal !== undefined) parts.push(goalLabel(turn.goal));
  if (commands > 0) parts.push(`执行了 ${commands} 条命令`);
  if (reads > 0) parts.push(`读取了 ${reads} 个文件`);
  if (edits > 0) parts.push(`编辑了 ${edits} 个文件`);
  if (tools > 0) parts.push(`调用了 ${tools} 次工具`);
  return parts.length === 0 ? '查看过程' : parts.join('，');
}

function AdditionalInput({ sessionId, input, highlight }: {
  sessionId: string; input: { text: string; images?: string[]; contentParts?: ProtocolTurnView['user']['contentParts']; at: string; seq?: number; commandId?: string; clientCommandId?: string; status?: 'pending' | 'queued' | 'sent' | 'failed' | 'uncertain'; error?: string }; highlight?: boolean;
}): React.ReactElement {
  return <div className={`user-message additional-input${highlight ? ' highlight' : ''}`} data-testid="additional-user-input"
    id={input.seq === undefined ? undefined : `e-${input.seq}`} data-event-seq={input.seq} tabIndex={-1}>
    <div className="user-meta"><span>介入当前轮 · 本轮补充消息</span><span>{input.status === undefined ? store.inputDeliveryLabel(sessionId, input.commandId ?? input.clientCommandId) : outboxLabel(input.status)}</span>
      <span>{new Date(input.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</span>
      </div>
    <div className="user-bubble"><Markdown text={displayCodexAsyncReply(input.text)} /><InputAttachments contentParts={input.contentParts} images={input.images} /></div>
    {input.seq === undefined ? null : <a className="link-button input-continuation" href={`#e-${input.seq}`} onClick={event => {
      event.preventDefault(); const element = document.getElementById(`e-${input.seq}`); element?.scrollIntoView({ block: 'start' }); element?.focus({ preventScroll: true });
      history.replaceState(null, '', `${location.pathname}${location.search}#e-${input.seq}`);
    }}>从这条补充继续查看</a>}
    {input.error === undefined ? null : <p role="alert">{input.error}</p>}
  </div>;
}

function outboxLabel(status: 'pending' | 'queued' | 'sent' | 'failed' | 'uncertain'): string {
  if (status === 'uncertain') return '原生结果待核对，未自动重发';
  if (status === 'pending') return '待发送';
  if (status === 'queued') return '队列中';
  if (status === 'sent') return '已送达';
  return '发送失败';
}

function formatUsageData(data: UsageData): string {
  const parts: string[] = [];
  if (data.inputTokens !== undefined || data.outputTokens !== undefined) {
    parts.push(`输入 ${data.inputTokens === undefined ? '未提供' : shortNumber(data.inputTokens)} / 输出 ${data.outputTokens === undefined ? '未提供' : shortNumber(data.outputTokens)} tok`);
  }
  if (data.cacheReadInputTokens !== undefined) parts.push(`缓存读取 ${shortNumber(data.cacheReadInputTokens)} tok`);
  if (data.cacheCreationInputTokens !== undefined) parts.push(`缓存写入 ${shortNumber(data.cacheCreationInputTokens)} tok`);
  if (data.totalCostUsd !== undefined) parts.push(`SDK 估算 $${data.totalCostUsd.toFixed(4)}`);
  if (data.tokensPerSecond !== undefined) parts.push(`约 ${data.tokensPerSecond.toFixed(1)} tok/s`);
  if (data.cacheHitRatio !== undefined) parts.push(`缓存命中 ${Math.round(data.cacheHitRatio * 100)}%`);
  return parts.join(' · ');
}

interface ChangeSummary {
  path: string;
  previousPath?: string;
  added: number;
  removed: number;
  fileId?: string;
  note?: string;
}

function ChangesCard({ changes, onOpenDiff }: { changes: ChangeSummary[]; onOpenDiff: (fileId: string, path: string) => void }): React.ReactElement {
  const added = changes.reduce((sum, change) => sum + change.added, 0);
  const removed = changes.reduce((sum, change) => sum + change.removed, 0);
  const notes = [...new Set(changes.map((change) => change.note).filter((note): note is string => note !== undefined))];
  return (
    <div className="changes-card" data-testid="changes-card">
      <div className="changes-head">
        <span className="file-tile">
          <Icon name="fileCode" size={16} />
        </span>
        <span className="title">
          已编辑 {changes.length} 个文件
          <span className="counts">
            <span className="added">+{added}</span> <span className="removed">-{removed}</span>
          </span>
        </span>
      </div>
      {changes.map((change) => (
        <button
          key={change.path}
          type="button"
          className="change-row"
          disabled={change.fileId === undefined}
          title={change.fileId === undefined ? '没有可显示的 diff' : '在右侧查看 diff'}
          onClick={() => change.fileId !== undefined && onOpenDiff(change.fileId, change.path)}
        >
          <span className="path">{change.previousPath ? `${change.previousPath} → ` : ''}{change.path}</span>
          <span className="counts">
            <span className="added">+{change.added}</span> <span className="removed">-{change.removed}</span>
          </span>
        </button>
      ))}
      {notes.map((note) => (
        <div key={note} className="change-note">
          {note}
        </div>
      ))}
    </div>
  );
}

function HotRow({ sessionId, item }: { sessionId: string; item: LiveItem }): React.ReactElement {
  return <><HotRowContent sessionId={sessionId} item={item} />{item.truncated?.text || item.truncated?.outputTail
    ? <p className="muted" role="status" data-testid="stream-window-notice">实时预览仅保留末尾内容。<Link to="/settings/native-events" search={{ sessionId }}>查看原生记录</Link></p> : null}</>;
}

function HotRowContent({ sessionId, item }: { sessionId: string; item: LiveItem }): React.ReactElement {
  if (item.observation?.state === 'lost') return <RecoveredHotItem item={item} />;
  const planText = nativePlanText(item);
  if (planText !== undefined) return <NativePlan text={planText} itemKey={item.itemKey} live />;
  const data = item.data as { text?: string; command?: string; outputTail?: string };
  if (item.kind === 'assistant.message') {
    if (store.getSession(sessionId)?.agent === 'antigravity' && data.text?.trimStart().startsWith('⚠ agent executor error:')) {
      return antigravityExecutorError(data.text) ? <AgentError message={data.text} sessionId={sessionId} /> : <span role="status">正在读取上游错误…</span>;
    }
    return <div className="hot-text">{data.text ?? ''}</div>;
  }
  if (item.kind === 'reasoning') {
    return (
      <div>
      <div className="step-line">
        <Icon name="sparkle" size={15} />
        <span className="label shimmer">思考中…</span>
        {data.text === undefined || data.text === '' ? null : <span className="detail reasoning-live-text">{data.text}</span>}
      </div>
      <NativeReasoningContent item={item} />
      </div>
    );
  }
  return (
    <div className="step-row">
      <div className="step-line">
        <Spinner size={14} />
        <span className="label">{item.kind === 'command' ? '正在运行' : '进行中'}</span>
        {item.kind === 'command' ? <span className="detail">{data.command ?? ''}</span> : null}
      </div>
      {data.outputTail !== undefined && data.outputTail !== '' ? <pre className="output">{data.outputTail}</pre> : null}
      {item.kind === 'tool.call' ? <CodexNativeToolStatus sessionId={sessionId} data={item.data as EventData['tool.call']} /> : null}
    </div>
  );
}

function StepLine({
  icon,
  label,
  detail,
  onClick,
  open,
  failed,
}: {
  icon: IconName;
  label: string;
  detail?: string;
  onClick?: () => void;
  open?: boolean;
  failed?: boolean;
}): React.ReactElement {
  const inner = (
    <>
      <Icon name={icon} size={15} />
      <span className="label">{label}</span>
      {detail === undefined || detail === '' ? null : <span className="detail">{detail}</span>}
      {failed === true ? <span className="status-failed">失败</span> : null}
      {onClick === undefined ? null : <Icon name={open === true ? 'chevronUp' : 'chevronDown'} size={13} strokeWidth={2} />}
    </>
  );
  if (onClick === undefined) return <div className="step-line">{inner}</div>;
  return (
    <button type="button" className="step-line" onClick={onClick} aria-expanded={open === true}>
      {inner}
    </button>
  );
}

function StepRow(props: { event: StoredEvent; deliveryEligible?: boolean; highlight?: boolean; onOpenDiff: (fileId: string, path: string) => void }): React.ReactElement {
  return <div id={`e-${props.event.seq}`} data-event-seq={props.event.seq} tabIndex={-1} className={props.highlight ? 'event-target highlight' : 'event-target'}>
    {(props.event.data as { truncated?: boolean }).truncated ? <p className="muted" role="status">流式缓冲达到上限，此处保留末尾片段；完整内容以原生终稿或原件为准。</p> : null}
    <StepContent {...props} />
  </div>;
}

function StepContent({
  event,
  deliveryEligible = false,
  highlight,
  onOpenDiff,
}: {
  event: StoredEvent;
  deliveryEligible?: boolean;
  highlight?: boolean;
  onOpenDiff: (fileId: string, path: string) => void;
}): React.ReactElement | null {
  const [open, setOpen] = useState(highlight === true);
  useEffect(() => { if (highlight) setOpen(true); }, [highlight]);
  const [subagentText, setSubagentText] = useState('');
  const [subagentBusy, setSubagentBusy] = useState(false);
  const [subagentNotice, setSubagentNotice] = useState<string>();
  const [subagentError, setSubagentError] = useState<string>();
  const className = `step-row ${highlight === true ? 'highlight' : ''}`;
  // Older ACP mappings stored context usage as an untyped unknown event.
  if (event.kind === 'unknown' && store.getSession(event.sessionId)?.agent === 'antigravity') {
    const usage = event.data as { sessionUpdate?: string; used?: number; size?: number } | null;
    if (usage?.sessionUpdate === 'usage_update' && Number.isSafeInteger(usage.used) && Number.isSafeInteger(usage.size)) return null;
  }
  // 渲染前再校验一次：不合格的事件显示占位，而不是让组件崩掉（F2）
  if (!isValidEventData(event.kind, event.data)) {
    return <div className="render-fallback">这条内容无法显示。<Link to="/settings/native-events" search={{ sessionId: event.sessionId }}>查看原生记录</Link></div>;
  }
  const toggle = (): void => setOpen((value) => !value);
  const claudeIncomplete = store.getSession(event.sessionId)?.agent === 'claude-code' && isIncompleteClaudeOutput(event);

  switch (event.kind) {
    case 'assistant.message': {
      const data = event.data as EventData['assistant.message'];
      if (store.getSession(event.sessionId)?.agent === 'antigravity' && antigravityExecutorError(data.text)) return <AgentError sessionId={event.sessionId} message={data.text} />;
      const confirmedDelivery = isArtifactDelivery(event, deliveryEligible);
      return (
        <div className={`${className} assistant`} data-testid="assistant-message" data-raw-text={data.text}>
          <Markdown text={data.text} eventSeq={event.seq} deliveryEligible={confirmedDelivery} />
          {claudeIncomplete ? <small className="muted" role="status" data-testid="claude-incomplete-output">原生输出未完成</small> : null}
        </div>
      );
    }
    case 'reasoning': {
      const data = event.data as EventData['reasoning'];
      if (data.text.trim() === '' && nativeReasoningContent(event).length === 0) return null;
      return (
        <div className={className}>
          <StepLine icon="sparkle" label="思考" onClick={toggle} open={open} />
          {claudeIncomplete ? <small className="muted" role="status" data-testid="claude-incomplete-output">原生思考未完成</small> : null}
          {open ? <div className="step-detail">{data.text}<NativeReasoningContent item={event} /></div> : null}
        </div>
      );
    }
    case 'command': {
      const data = event.data as EventData['command'];
      const declined = nativeOperationDeclined(event);
      const failed = data.status === 'failed' || declined;
      return (
        <div className={className}>
          <StepLine icon="terminal" label={declined ? '命令已拒绝' : '运行命令'} detail={data.label ?? data.command} onClick={toggle} open={open} failed={failed} />
          {open ? <pre className="output">{data.outputTail === undefined || data.outputTail === '' ? '（无输出）' : data.outputTail}</pre> : null}
        </div>
      );
    }
    case 'file.read': {
      const data = event.data as EventData['file.read'];
      return (
        <div className={className}>
          <StepLine icon="fileText" label={failedFileOperation(event) ? '读取失败' : '读取'} detail={data.label ?? data.path} failed={failedFileOperation(event)} />
          {fileOperationError(event) === undefined ? null : <pre className="output">{fileOperationError(event)}</pre>}
        </div>
      );
    }
    case 'file.change': {
      const data = { ...event.data as EventData['file.change'], changes: nativeFileChanges(event) };
      const first = data.changes[0];
      const detail =
        first === undefined ? data.path ?? '' : data.changes.length > 1 ? `${first.path} 等 ${data.changes.length} 个文件` : `${first.previousPath ? `${first.previousPath} → ` : ''}${first.path}`;
      return (
        <div className={className}>
          <StepLine
            icon="edit"
            label={nativeOperationDeclined(event) ? '改动已拒绝' : failedFileOperation(event) ? '编辑失败' : '编辑'}
            detail={detail}
            failed={failedFileOperation(event)}
            {...(failedFileOperation(event) ? {} : data.changes.length > 1 ? { onClick: toggle, open } : first?.diffFileId === undefined ? {} : { onClick: () => onOpenDiff(first.diffFileId ?? '', first.path) })}
          />
          {open && data.changes.length > 1 ? <ul className="file-change-review-list">{data.changes.map((change, index) => <li key={`${change.path}:${index}`}>
            <button type="button" className="link-button" disabled={!change.diffFileId} onClick={() => change.diffFileId && onOpenDiff(change.diffFileId, change.path)} title={change.path}>{change.previousPath ? `${change.previousPath} → ` : ''}{change.path}</button>
            <span className="muted">+{change.added} −{change.removed}{change.diffFileId ? '' : ` · ${change.note ?? '没有可显示的文本差异'}`}</span>
          </li>)}</ul> : null}
          {fileOperationError(event) === undefined ? null : <pre className="output">{fileOperationError(event)}</pre>}
        </div>
      );
    }
    case 'tool.call': {
      if ((event.data as EventData['tool.call']).name === 'claude-hook') return <div className={className}><ClaudeHookCard data={event.data as EventData['tool.call']} /></div>;
      const review = codexReviewItem(event);
      if (review !== undefined) return <div className={className}>
        <StepLine icon="listChecks" label={review.phase === 'started' ? '开始原生 Review' : '原生 Review 结果'} detail={review.phase === 'started' ? review.text : undefined} />
        {review.phase === 'finished' ? <div data-testid="codex-review-result" data-native-item-key={event.itemKey} data-raw-text={review.text}><Markdown text={review.text} /></div> : null}
      </div>;
      const data = event.data as EventData['tool.call'];
      const toolInput = data.input as Record<string, unknown>;
      const collabStatus = store.getSession(event.sessionId)?.agent === 'codex' ? codexCollabCallStatus(data) : undefined;
      const childId = data.name === 'subagent' && typeof toolInput?.['childId'] === 'string' ? toolInput['childId'] : undefined;
      const dsh = store.getSession(event.sessionId)?.agent === 'dsh';
      const parentSessionId = typeof toolInput?.['parentSessionId'] === 'string' ? toolInput['parentSessionId'] : undefined;
      const canOpenDshChild = dsh && childId !== undefined && parentSessionId !== undefined && toolInput?.['mode'] !== 'external'
        && !store.isViewingConversationHistory(event.sessionId) && parentSessionId === store.getSession(event.sessionId)?.nativeId;
      const canControlChild = !dsh && childId !== undefined && toolInput?.['mode'] === 'continuable';
      const sendSubagent = async (): Promise<void> => {
        if (childId === undefined || subagentText.trim() === '') return;
        setSubagentBusy(true); setSubagentNotice(undefined); setSubagentError(undefined);
        try {
          const result = await api.sendSubagent(event.sessionId, childId, subagentText);
          if ('receipt' in result && result.receipt.state === 'completed') { setSubagentText(''); setSubagentNotice('原生已接收子消息；运行结果请查看子会话。'); }
          else setSubagentError('子消息接收待核对，请打开子会话查看回执和原生队列。');
        } catch (cause) {
          setSubagentError(`${cause instanceof Error ? cause.message : String(cause)}。子消息接收待核对。`);
        } finally {
          setSubagentBusy(false);
        }
      };
      const stopSubagent = async (): Promise<void> => {
        if (childId === undefined) return;
        setSubagentBusy(true); setSubagentNotice(undefined); setSubagentError(undefined);
        try {
          const result = await api.interruptSubagent(event.sessionId, childId);
          setSubagentNotice('receipt' in result && result.receipt.state === 'submitted'
            ? '停止请求已被原生接受，请查看子 Agent 当前状态。' : '请核对子 Agent 当前状态；刷新不会重发停止请求。');
        } catch (cause) {
          setSubagentError(`${cause instanceof Error ? cause.message : String(cause)}。停止结果待核对。`);
        } finally {
          setSubagentBusy(false);
        }
      };
      return (
        <div className={className}>
          <StepLine
            icon={data.name === 'ToolSearch' ? 'search' : data.name === 'WebFetch' || data.name === 'WebSearch' || data.name === 'web_search' ? 'globe' : 'tool'}
            label={data.label ?? data.name}
            detail={toolDetail(data.input)}
            onClick={toggle}
            open={open}
            failed={(collabStatus ?? data.status) === 'failed'}
          />
          {collabStatus === undefined ? null : <p className="muted" role="status" data-testid="codex-collab-call-status"
            data-native-call-id={typeof toolInput?.['id'] === 'string' ? toolInput['id'] : undefined}>
            原生 {typeof toolInput?.['tool'] === 'string' ? toolInput['tool'] : data.name} 调用 · {codexCollabCallStatusLabel(collabStatus)}
          </p>}
          {claudeIncomplete ? <p className="muted" role="status" data-testid="claude-incomplete-tool">原生工具输入未完成，执行状态待核对</p> : null}
          {open ? (
            <pre className="output">
              {JSON.stringify(data.input, null, 2)}
              {data.output === undefined ? '' : `\n\n→ ${typeof data.output === 'string' ? data.output : JSON.stringify(data.output, null, 2)}`}
            </pre>
          ) : null}
          <CodexNativeToolStatus sessionId={event.sessionId} data={data} />
          {canControlChild ? <div className="subagent-controls"><input className="text-input" value={subagentText} onChange={(event) => setSubagentText(event.target.value)} placeholder="给子 Agent 发送消息" disabled={subagentBusy} /><button type="button" className="btn small" onClick={() => void sendSubagent()} disabled={subagentBusy || subagentText.trim() === ''}>继续</button><button type="button" className="btn small ghost danger-text" onClick={() => void stopSubagent()} disabled={subagentBusy}>打断</button></div> : null}
          {canOpenDshChild ? <div className="subagent-controls"><button type="button" className="btn small" data-testid="dsh-timeline-child-open" onClick={() => openDshSubagent({ sessionId: event.sessionId, parentSessionId, childSessionId: childId })}>打开子会话</button></div> : null}
          {dsh && childId !== undefined && !canOpenDshChild ? <p className="muted">请从当前子 Agent 面板核对子会话身份和可用操作。</p> : null}
          {subagentNotice === undefined ? null : <p role="status">{subagentNotice}</p>}
          {subagentError === undefined ? null : <p role="alert">{subagentError}</p>}
        </div>
      );
    }
    case 'plan': {
      const data = event.data as EventData['plan'];
      const text = nativePlanText(event);
      if (text !== undefined) return <NativePlan text={text} itemKey={event.itemKey} incomplete={data.incomplete} />;
      const hasItems = data.items.length > 0;
      return (
        <div className={className}>
          <StepLine
            icon="listChecks"
            label="更新了计划"
            detail={`${data.items.length} 项`}
            onClick={hasItems ? toggle : undefined}
            open={open}
          />
          {open && hasItems ? (
            <ul className="task-items" style={{ marginLeft: 23 }}>
              {data.items.map((item, index) => {
                const rawStatus: string = item.status;
                const status = rawStatus === 'done' ? 'completed' : rawStatus;
                return (
                  <li key={index} className={status}>
                    {status === 'completed' ? (
                      <Icon name="check" size={14} strokeWidth={2.2} />
                    ) : status === 'in_progress' ? (
                      <Spinner size={13} />
                    ) : status === 'failed' ? (
                      <Icon name="alert" size={14} />
                    ) : (
                      <Icon name="more" size={14} />
                    )}
                    <span>{item.text}</span>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      );
    }
    case 'goal': {
      const data = event.data as EventData['goal'];
      return (
        <div className={className}>
          <StepLine icon="target" label={goalLabel(data)} detail={data.objective} />
        </div>
      );
    }
    case 'approval.request': {
      const data = event.data as EventData['approval.request'];
      return <ApprovalCard event={event} data={data} />;
    }
    case 'question': {
      const data = event.data as EventData['question'];
      return <QuestionCard event={event} data={data} />;
    }
    case 'notice': {
      const data = event.data as EventData['notice'];
      return (
        <div className="notice-card" data-testid="notice-card" data-level={data.level}>
          <Icon name="alert" size={15} />
          <div><span>{data.text}</span>{data.details === undefined ? null : <details>
            <summary>查看失败尝试的部分输出</summary><pre className="output">{data.details}</pre>
          </details>}</div>
        </div>
      );
    }
    case 'error': {
      const data = event.data as EventData['error'];
      return <AgentError message={data.message} sessionId={event.sessionId} />;
    }
    case 'unknown': {
      const data = event.data as EventData['unknown'];
      return (
        <div className={className} data-testid="unknown-card">
          <StepLine icon="help" label="未知事件" detail={data.nativeType} onClick={toggle} open={open} />
          {claudeIncomplete ? <small className="muted" role="status" data-testid="claude-incomplete-output">原生不透明内容未完成</small> : null}
          {open ? <pre className="output">{JSON.stringify(event.native ?? event.data, null, 2)}</pre> : null}
        </div>
      );
    }
    default:
      return null;
  }
}

function NativePlan({ text, itemKey, incomplete, live }: { text: string; itemKey: string; incomplete?: boolean; live?: boolean }): React.ReactElement {
  return <div className="step" data-testid="native-plan" data-item-key={itemKey}>
    <StepLine icon="listChecks" label={live ? '正在生成计划' : incomplete ? '计划未完成' : '原生计划'} />
    <div className="step-detail" data-testid="native-plan-text" data-raw-text={text}><Markdown text={text} /></div>
  </div>;
}

function toolDetail(input: unknown): string {
  if (input === null || typeof input !== 'object') return typeof input === 'string' ? input : '';
  const record = input as Record<string, unknown>;
  for (const key of ['query', 'url', 'file_path', 'path', 'pattern', 'command', 'description', 'subject', 'prompt']) {
    const value = record[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return '';
}

/** 从审批详情里取出最该让人看到的那一行：命令原文或文件路径 */
function approvalWhat(data: EventData['approval.request']): string {
  try {
    const parsed = JSON.parse(data.detail) as Record<string, unknown>;
    const input = (parsed['input'] ?? parsed['arguments'] ?? parsed) as Record<string, unknown>;
    for (const key of ['command', 'cmd', 'file_path', 'path', 'url']) {
      const value = input[key] ?? parsed[key];
      if (typeof value === 'string' && value !== '') return value;
      if (Array.isArray(value)) return value.join(' ');
    }
  } catch {
    // detail 不是 JSON：取第一行
  }
  return data.detail.split('\n')[0] ?? '';
}

function DshApprovalRecovery({ event, data }: { event: StoredEvent; data: EventData['approval.request'] }): React.ReactElement {
  const [view, setView] = useState<DshApprovalRecoveryView>();
  const [error, setError] = useState(''); const [refresh, setRefresh] = useState(0);
  const submission = store.getInteractionSubmission(event.sessionId, 'approve', data.approvalId);
  const isRetry = store.isDshApprovalRetry(event.sessionId, data.approvalId);
  const retrying = isRetry && submission?.status === 'pending';
  useEffect(() => {
    let current = true; setView(undefined); setError('');
    void api.dshApprovalRecovery(event.sessionId, data.approvalId).then(value => { if (current) setView(value); })
      .catch(error => { if (current) setError(String(error)); });
    return () => { current = false; };
  }, [event.sessionId, event.seq, data.approvalId, refresh]);
  useEffect(() => {
    if (isRetry && submission !== undefined && ['failed', 'uncertain'].includes(submission.status)) {
      setView(undefined); setError(submission.error ?? '原回应提交结果待核对，请重新核对审批');
    }
  }, [isRetry, submission]);
  if (view?.status === 'available') return <div className="approval-recovery">
    <p>原回应：{data.options.find(option => option.id === view.optionId)?.label ?? view.optionId}</p>
    <button type="button" className="btn" disabled={retrying} onClick={() => store.retryDshApproval(event.sessionId, view)}>{retrying ? '正在提交原回应…' : '重试原回应'}</button>
  </div>;
  return <div className="approval-recovery">
    <p role={error ? 'alert' : 'status'}>{error || (view?.status === 'unavailable' ? view.reason : '正在核对原审批…')}</p>
    {view !== undefined || error ? <button type="button" className="btn" onClick={() => setRefresh(value => value + 1)}>重新核对审批</button> : null}
  </div>;
}

function ApprovalCard({ event, data }: { event: StoredEvent; data: EventData['approval.request'] }): React.ReactElement {
  useStoreVersion();
  const submission = data.submission === 'sent' || data.submission === 'uncertain'
    ? { commandId: '', status: data.submission } : store.getInteractionSubmission(event.sessionId, 'approve', data.approvalId)
      ?? (data.submission === undefined ? undefined : { commandId: '', status: data.submission });
  const synchronized = store.isInteractionSynced(event.sessionId, 'approve', data.approvalId);
  const isRetry = store.isDshApprovalRetry(event.sessionId, data.approvalId);
  const busy = !synchronized || isRetry || submission !== undefined && ['pending', 'sent', 'uncertain'].includes(submission.status);
  // 处理过的审批要显示结果、不再显示按钮（F11 / F17）；结果也可能来自其他界面
  const resolution = [...store.getEvents(event.sessionId)]
    .reverse()
    .find((item) => item.kind === 'approval.resolved' && (item.data as EventData['approval.resolved']).approvalId === data.approvalId);
  const resolvedText = (() => {
    if (resolution === undefined) return null;
    const resolved = resolution.data as EventData['approval.resolved'];
    if (resolved.optionId === 'outcome-unknown') return '原生轮次已结束，审批结果未确认';
    if (resolved.optionId === 'allow-native-suggestions') return '已允许一次并提交原生权限建议';
    const option = resolved.optionId.toLowerCase();
    if (option === 'grant-turn') return '已允许本轮额外权限';
    if (option === 'grant-session') return '已允许本会话额外权限';
    if (option === 'deny-permissions') return '已拒绝额外权限';
    const result = ['allow', 'accept', 'acceptforsession', 'allowed-once', 'approved', 'approved_for_session', 'approve', 'allow-always', 'allowed-always'].includes(option)
      ? '已允许一次'
      : ['reject', 'rejected', 'deny', 'decline', 'declined', 'denied'].includes(option)
        ? '已拒绝'
        : ['cancelled', 'cancel', 'canceled', 'aborted'].includes(option)
          ? '已取消'
          : '已处理';
    if (store.getSession(event.sessionId)?.agent === 'dsh') return option === 'unavailable' ? '原生未取得审批回应，权限未获准' : `原生${result}`;
    return resolved.by === 'other' ? `已在其他界面处理：${result}` : result;
  })();
  const what = approvalWhat(data);
  const toolName = data.tool ?? data.title;

  if (resolvedText !== null) {
    return (
      <div className="approval-card resolved" data-testid="approval-card" data-state="resolved" data-sync={synchronized ? 'ready' : 'loading'} data-tool={toolName} data-resolved="true">
        <Icon name="check" size={15} strokeWidth={2.2} />
        <span className="approval-result">{resolvedText}</span>
        {what === '' ? null : <span className="what">· {what}</span>}
        {synchronized ? null : <span>历史记录，当前状态尚未核对</span>}
      </div>
    );
  }
  return (
    <div className="approval-card" data-testid="approval-card" data-state="pending" data-sync={synchronized ? 'ready' : 'loading'} data-tool={toolName}>
      <div className="approval-title">
        <Icon name="shield" size={16} />
        {data.title}
      </div>
      {data.planMarkdown === undefined && what !== '' ? <div className="approval-command">{what}</div> : null}
      {data.reason === undefined || data.reason === '' ? null : <div className="approval-reason">{data.reason}</div>}
      {data.planMarkdown === undefined ? null : (
        <div className="approval-plan">
          <Markdown text={data.planMarkdown} />
        </div>
      )}
      <details className="approval-details">
        <summary>详情</summary>
        <pre className="output">{data.detail}</pre>
      </details>
      {synchronized ? <InteractionStatus submission={submission} /> : <InteractionSyncStatus sessionId={event.sessionId} kind="approve" id={data.approvalId} />}
      {synchronized && (submission?.status === 'uncertain' || isRetry) && store.getSession(event.sessionId)?.agent === 'dsh'
        ? <DshApprovalRecovery event={event} data={data} /> : null}
      <div className="approval-actions">
        {data.options.map((option, index) => {
          const deny = /deny|reject|decline|cancel/i.test(option.id);
          return (
            <button
              key={option.id}
              type="button"
              className={`btn ${index === 0 && !deny ? 'primary' : ''}`}
              disabled={busy}
              onClick={() => {
                store.approve(event.sessionId, data.approvalId, option.id);
              }}
            >
              {option.label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function InteractionStatus({ submission }: { submission: ReturnType<typeof store.getInteractionSubmission> }): React.ReactElement | null {
  if (submission === undefined) return null;
  const text = submission.status === 'failed' ? submission.error ?? '提交失败，请重试'
    : submission.status === 'uncertain' ? '提交结果待核对，请等待会话同步'
    : submission.status === 'collected' ? '此答案已保存，等待其他问题'
    : submission.status === 'queued' ? '回答已排队，等待发送；可在输入队列中取消'
    : submission.status === 'sent' ? '已提交，等待原生结果'
    : store.connectionState === 'online' ? '正在提交…' : '等待连接后提交…';
  return <p role={submission.status === 'failed' ? 'alert' : 'status'}>{text}</p>;
}

function InteractionSyncStatus({ sessionId, kind, id }: { sessionId: string; kind: InteractionKind; id: string }): React.ReactElement {
  const [error, setError] = useState('');
  return <div>
    <p role="status">交互状态尚未确认，暂时不能提交。</p>
    <button type="button" className="btn" onClick={() => { setError(''); void store.refreshInteraction(sessionId, kind, id).catch(error => setError(String(error))); }}>重新核对状态</button>
    {error ? <p role="alert">{error}</p> : null}
  </div>;
}

function QuestionCard({ event, data }: { event: StoredEvent; data: EventData['question'] }): React.ReactElement {
  const surface = useContext(QuestionAnswerSurface);
  if (surface !== undefined && !surface.inside && surface.ids.has(data.questionId)) return <div className="question-answer-placeholder">
    <span>{data.prompt}</span><button type="button" className="btn small" onClick={() => surface.focus(data.questionId)}>在回答区查看</button>
  </div>;
  return <QuestionCardContent event={event} data={data} />;
}

function QuestionCardContent({ event, data }: { event: StoredEvent; data: EventData['question'] }): React.ReactElement {
  const answerSurface = useContext(QuestionAnswerSurface);
  useSyncExternalStore(subscribeQuestionDrafts, questionDraftVersion);
  const identity = store.getSession(event.sessionId)?.agent === 'dsh' ? data.dshQuestion : undefined;
  const generalDraftKey = questionDraftKey(event, data);
  const draft = () => data.isSecret ? { selected: [], custom: '' } : identity === undefined ? readQuestionDraft(generalDraftKey) : store.dshQuestionWaits.drafts.read(event.sessionId, identity);
  const [selected, setSelected] = useState<string[]>(() => draft().selected);
  const [text, setText] = useState(() => draft().custom);
  const draftIdentity = data.isSecret ? undefined : identity === undefined ? generalDraftKey
    : JSON.stringify([event.sessionId, identity.nativeId, identity.callId, identity.itemId]);
  const edited = useRef(false);
  const restoredDraft = useRef(draftIdentity);
  useEffect(() => {
    if (draftIdentity === undefined || restoredDraft.current === draftIdentity) return;
    restoredDraft.current = draftIdentity;
    edited.current = false;
    const saved = draft(); setSelected(saved.selected); setText(saved.custom);
  }, [draftIdentity]);
  const [hidden, setHidden] = useState(false);
  const [submittedAnswer, setSubmittedAnswer] = useState<SubmittedQuestionAnswer>();
  const [checkingGroup, setCheckingGroup] = useState(false);
  const [groupError, setGroupError] = useState('');
  useStoreVersion();
  const submission = data.submission === 'sent' || data.submission === 'queued' || data.submission === 'uncertain'
    ? { commandId: '', status: data.submission, error: data.submissionError } : store.getInteractionSubmission(event.sessionId, 'answer', data.questionId)
      ?? (data.submission === undefined ? undefined : { commandId: '', status: data.submission, error: data.submissionError });
  const synchronized = store.isInteractionSynced(event.sessionId, 'answer', data.questionId);
  const isRetry = store.isDshQuestionRetry(event.sessionId, data.questionId);
  const submitting = submission !== undefined && ['pending', 'sent', 'queued', 'uncertain'].includes(submission.status);
  const wait = useDshQuestionWait(event.sessionId, data.questionId, identity, data.status !== 'answered' && data.status !== 'skipped', synchronized && !submitting && store.connectionState === 'online');
  const collapsed = wait?.hidden ?? hidden;
  // Draft edits do not execute anything. Keep their DOM focus/IME state while
  // new events await durable cache writes; submitting still requires sync.
  const editingDisabled = submitting || checkingGroup || identity?.timed === true && identity.phase === 'open' && wait?.card.snapshot().channel !== 'waterfall';
  const busy = !synchronized || editingDisabled;
  const edit = (nextSelected: string[], nextText: string): void => {
    edited.current = true;
    setSelected(nextSelected); setText(nextText); wait?.card.engage();
    if (!data.isSecret) {
      if (identity !== undefined) store.dshQuestionWaits.drafts.save(event.sessionId, identity, 'editing', { selected: nextSelected, custom: nextText });
      saveQuestionDraft(generalDraftKey, { selected: nextSelected, custom: nextText }, identity === undefined);
    } else if (submission?.status === 'collected') markSecretQuestionEdited(generalDraftKey);
  };
  useEffect(() => {
    if (data.isSecret && submission?.status === 'collected') acceptSecretQuestionAnswer(generalDraftKey, submission.commandId);
  }, [generalDraftKey, data.isSecret, submission?.status, submission?.commandId]);
  useEffect(() => {
    if (identity === undefined || data.isSecret || data.status === 'answered' || data.status === 'skipped') return;
    const current = draft();
    if (current.selected.length || current.custom !== '') saveQuestionDraft(generalDraftKey, current, false);
  }, [draftIdentity]);
  useEffect(() => {
    let current = true;
    setSubmittedAnswer(undefined);
    if (data.isSecret || data.submission === undefined && data.status !== 'answered') return;
    void api.interaction(event.sessionId, 'answer', data.questionId).then(result => {
      if (!current || result.event?.kind !== 'question' || (result.event.data as EventData['question']).questionId !== data.questionId) return;
      setSubmittedAnswer(result.submittedAnswer);
      if (result.submittedAnswer !== undefined && data.status !== 'answered' && data.status !== 'skipped') acceptQuestionAnswer(generalDraftKey, { selected: result.submittedAnswer.selected, custom: result.submittedAnswer.custom ?? '' });
      const local = draft();
      if (result.submittedAnswer !== undefined && !edited.current && local.selected.length === 0 && local.custom === '' && data.status !== 'answered' && data.status !== 'skipped') {
        const saved = { selected: result.submittedAnswer.selected, custom: result.submittedAnswer.custom ?? '' };
        setSelected(saved.selected); setText(saved.custom);
      }
    }).catch(() => undefined);
    return () => { current = false; };
  }, [event.sessionId, data.questionId, data.isSecret, data.submission, data.status]);
  useEffect(() => {
    if (data.status === 'answered' || data.status === 'skipped') clearQuestionDraft(generalDraftKey);
  }, [generalDraftKey, data.status]);
  const group = data.groupId === undefined ? [event] : latestQuestions(store.getEvents(event.sessionId)).filter(item => item.turnId === event.turnId && (item.data as EventData['question']).groupId === data.groupId);
  const position = group.findIndex(item => (item.data as EventData['question']).questionId === data.questionId) + 1;
  const remaining = group.filter(needsQuestionAnswer);
  const unsaved = submission?.status === 'collected' && questionHasUnsavedChanges(generalDraftKey);
  const completesGroup = group.length > 1 && group.filter(awaitsQuestionAnswer).every(item => (item.data as EventData['question']).questionId === data.questionId);
  const otherEdits = completesGroup ? group.filter(item => (item.data as EventData['question']).questionId !== data.questionId
    && (item.data as EventData['question']).submission === 'collected' && questionHasUnsavedChanges(questionDraftKey(item, item.data as EventData['question']))) : [];
  const next = remaining.find(item => (item.data as EventData['question']).questionId !== data.questionId);
  const groupLabel = group.length > 1 ? `第 ${position} / ${group.length} 题 · ${remaining.length} 题待回答` : undefined;
  const answerPreview = submittedAnswer === undefined || data.isSecret ? null : <div className="question-answer-preview" data-testid="question-answer-preview">
    <span className="muted">提交的回答</span>
    {submittedAnswer.selected.length ? <ul>{submittedAnswer.selected.map((id, index) => <li key={`${id}-${index}`}>{data.options?.find(option => option.id === id)?.label ?? id}</li>)}</ul> : null}
    {submittedAnswer.custom ? <div className="question-answer-text">{submittedAnswer.custom}</div> : null}
  </div>;
  const submitAnswer = async (intent?: 'queue'): Promise<void> => {
    setGroupError('');
    if (completesGroup) {
      setCheckingGroup(true);
      try {
        for (const item of group) {
          const question = item.data as EventData['question'];
          if (question.questionId === data.questionId || question.submission !== 'collected') continue;
          const result = await api.interaction(event.sessionId, 'answer', question.questionId);
          if (!question.isSecret && result.submittedAnswer === undefined) {
            setGroupError('暂时无法核对本组已保存的答案，请稍后重试。'); return;
          }
          if (result.submittedAnswer !== undefined && !question.isSecret) acceptQuestionAnswer(questionDraftKey(item, question), { selected: result.submittedAnswer.selected, custom: result.submittedAnswer.custom ?? '' });
          if (questionHasUnsavedChanges(questionDraftKey(item, question))) {
            setGroupError('其他题还有未保存的修改，请先更新对应答案。');
            return;
          }
        }
      } catch {
        setGroupError('暂时无法核对本组已保存的答案，请稍后重试。'); return;
      } finally { setCheckingGroup(false); }
    }
    store.answer(event.sessionId, data.questionId, { selected, custom: text }, intent === undefined ? undefined : { intent });
    if (data.isSecret) setText('');
  };
  const blocking = data.isBlocking !== false;
  const waitingText = data.asyncReply
    ? '这个问题还在等你回答，Agent 可以继续做其他工作。请在本题填写并提交；普通聊天消息不会自动标记本题已答。'
    : blocking ? '当前原生步骤正在等待你回答。请在本题填写并提交。' : '你仍可以回答本题，Agent 不会因此暂停。';
  const nonblockingLabel = blocking ? null : <span className="what">非阻塞提问</span>;
  const nativeDshCancelled = store.getSession(event.sessionId)?.agent === 'dsh' && data.status === 'skipped' && data.outcome === 'cancel';
  if (data.status === 'answered' || data.status === 'skipped') {
    return (
      <div className="approval-card resolved question-resolved" data-testid="question-card" data-question-id={data.questionId} data-state="resolved" data-sync={synchronized ? 'ready' : 'loading'} data-blocking={blocking}>
        <Icon name="check" size={15} strokeWidth={2.2} />
        <span>{data.resolution === 'outcome-unknown' ? '原生轮次已结束，答案结果未确认' : nativeDshCancelled ? '已取消' : data.resolution === 'native-resolved' ? '原生已回答' : data.resolution === 'external' ? data.asyncReply ? '已在原生客户端回答' : '已由原生结束' : data.outcome === 'decline' ? '已拒绝' : data.status === 'skipped' ? '已取消' : data.asyncReply ? '原生已收到回答' : '已回答'}</span>
        <span className="what">· {data.prompt}</span>
        {nonblockingLabel}
        {answerPreview}
        {synchronized ? null : <span>历史记录，当前状态尚未核对</span>}
      </div>
    );
  }
  if (data.elicitation !== undefined) return <div className="question-card" data-testid="question-card" data-question-id={data.questionId} tabIndex={-1} data-state="pending" data-sync={synchronized ? 'ready' : 'loading'} data-blocking={blocking}>
    <div className="approval-title">{data.header ?? '原生交互'}</div><p>{data.prompt}</p>
    <p role="status">{waitingText}</p>
    {data.isSecret ? <p>敏感表单内容只在本页面保留，刷新后需要重新输入。</p> : null}
    {synchronized ? <InteractionStatus submission={submission} /> : <InteractionSyncStatus sessionId={event.sessionId} kind="answer" id={data.questionId} />}
    <ElicitationForm form={data.elicitation} busy={busy} submit={answer => store.answer(event.sessionId, data.questionId, answer)} />
  </div>;
  return (
    <div className="question-card" data-testid="question-card" data-question-id={data.questionId} tabIndex={-1} data-state="pending" data-sync={synchronized ? 'ready' : 'loading'} data-blocking={blocking}>
      <div className="approval-title">
        <Icon name="help" size={16} />
        {data.header ?? '需要你回答'}
      </div>
      <div className="question-progress">{groupLabel ? <span>{groupLabel}</span> : null}<span>{data.options?.length ? data.multiSelect ? '可多选' : '请选择一项' : '文字回答'}</span></div>
      {identity?.phase === 'continued' ? null : <p role="status">{waitingText}</p>}
      <div className="question-prompt">{data.prompt}</div>
      {wait !== undefined && identity?.timed ? <DshQuestionWait entry={wait} /> : null}
      {identity === undefined ? null : <button type="button" className="btn ghost" onClick={() => { if (wait === undefined) setHidden(!hidden); else store.dshQuestionWaits.toggleSurface(wait); }}>{collapsed ? '展开回答' : '收起回答'}</button>}
      {collapsed ? null : <div onFocusCapture={() => wait?.card.holdFocus()} onBlurCapture={event_ => {
        if (!event_.currentTarget.contains(event_.relatedTarget as Node | null)) wait?.card.releaseFocus();
      }}>
      <div className="question-options" role={data.multiSelect === true ? 'group' : 'radiogroup'} aria-label={data.prompt}>
        {(data.options ?? []).map((option) => (
          <label key={option.id} className={`question-option${selected.includes(option.id) ? ' selected' : ''}`}>
            <input
              type={data.multiSelect === true ? 'checkbox' : 'radio'}
              name={data.questionId}
              disabled={editingDisabled}
              checked={selected.includes(option.id)}
              onChange={() => edit(data.multiSelect === true ? selected.includes(option.id) ? selected.filter(id => id !== option.id) : [...selected, option.id] : [option.id], text)}
            />
            <span>
              {option.label}
              {option.description !== undefined ? <span className="desc">{option.description}</span> : null}
            </span>
          </label>
        ))}
      </div>
      {data.allowsFreeText !== false ? (
        !data.isSecret ? <label className="question-custom-label">{data.options?.length ? '补充说明（可选）' : '你的回答'}<textarea className="text-input" rows={3} disabled={editingDisabled} placeholder={data.options?.length ? '也可以直接写出你的要求，支持多行' : '输入回答，Enter 换行'} aria-label="其他回答" value={text} onChange={event_ => edit(selected, event_.target.value)} /></label>
          : <input className="text-input" type={data.isSecret ? 'password' : 'text'} autoComplete={data.isSecret ? 'off' : undefined} spellCheck={data.isSecret ? false : undefined} disabled={editingDisabled} placeholder={data.isSecret ? '输入敏感回答' : '其他（可选）'} aria-label="其他回答" value={text} onChange={(event_) => edit(selected, event_.target.value)} />
      ) : null}
      {data.isSecret ? <p>敏感回答只在本页面保留，刷新后需要重新输入。</p> : null}
      {synchronized ? unsaved ? <p role="status" data-testid="question-unsaved">本题有未保存的修改，请更新答案后再提交整组。</p> : <InteractionStatus submission={submission} /> : <InteractionSyncStatus sessionId={event.sessionId} kind="answer" id={data.questionId} />}
      {submission?.status === 'collected' ? answerPreview : null}
      {otherEdits.length ? <div className="question-unsaved-warning" role="status" data-testid="question-group-unsaved">
        <span>其他题还有未保存的修改，请先更新：</span>
        {otherEdits.map(item => <button key={(item.data as EventData['question']).questionId} type="button" className="btn" onClick={event_ => answerSurface?.inside ? answerSurface.focus((item.data as EventData['question']).questionId) : focusQuestion(event_.currentTarget.closest('.timeline'), (item.data as EventData['question']).questionId)}>返回第 {group.indexOf(item) + 1} 题修改</button>)}
      </div> : null}
      {groupError ? <p role="alert">{groupError}</p> : null}
      {synchronized && (submission?.status === 'uncertain' || isRetry) && store.getSession(event.sessionId)?.agent === 'dsh'
        ? <DshQuestionRecovery event={event} questionId={data.questionId} /> : null}
      <div className="approval-actions">
        <button
          type="button"
          className="btn primary"
          disabled={busy || otherEdits.length > 0 || selected.length === 0 && text.trim() === ''}
          onClick={() => void submitAnswer()}
        >
          {checkingGroup ? '正在核对本组答案…' : group.length > 1 ? submission?.status === 'collected' ? '更新本题答案' : completesGroup ? '提交本组回答' : '保存本题答案' : '提交'}
        </button>
        {next ? <button type="button" className="btn" onClick={event_ => answerSurface?.inside ? answerSurface.focus((next.data as EventData['question']).questionId) : focusQuestion(event_.currentTarget.closest('.timeline'), (next.data as EventData['question']).questionId)}>回答下一题</button> : null}
        {data.asyncReply && ['running', 'waiting'].includes(store.getSession(event.sessionId)?.status ?? '') ? <button type="button" className="btn" data-testid="question-queue-answer" disabled={busy || otherEdits.length > 0 || selected.length === 0 && text.trim() === ''}
          onClick={() => void submitAnswer('queue')}>排队回答</button> : null}
      </div>
      </div>}
    </div>
  );
}

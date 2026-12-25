/** Revisioned drafts are isolated by Session. A late read cannot overwrite
 * another Session or edits accepted after that read began. */
export interface DraftContent<Part = unknown> { version: 1; parts: Part[]; collaborationMode?: 'default' | 'plan' }
export interface InputDraft<Part = unknown> {
  sessionId: string; revision: number; text: string; contentParts: DraftContent<Part>; updatedAt: number;
}
export interface InputDraftStore<Part = unknown> {
  getDraft(sessionId: string): Promise<InputDraft<Part> | undefined>;
  putDraft(draft: InputDraft<Part>, expectedRevision: number): Promise<void>;
}
type DraftRecoveryStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
interface PendingDraft<Part> { baseRevision: number; draft: InputDraft<Part>; writing?: InputDraft<Part> }
const recoveryKey = (id: string): string => `wdcc-pending-draft:v1:${id}`;
const sameDraft = (a: InputDraft, b: InputDraft): boolean => a.sessionId === b.sessionId && a.revision === b.revision
  && a.text === b.text && JSON.stringify(a.contentParts) === JSON.stringify(b.contentParts);
export class DraftConflictError extends Error { constructor() { super('草稿已在其他页面变化，请重新核对'); } }
export class DraftController<Part = unknown> {
  private current?: InputDraft<Part>;
  private generation = 0;
  private editSequence = 0;
  private restoring = false;
  private readonly durableRevisions = new Map<string, number>();
  private readonly writes = new Map<string, Promise<void>>();
  private readonly writing = new Map<string, InputDraft<Part>>();
  private readonly saved = new Map<string, InputDraft<Part>>();
  private readonly openSequences = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  /** Save failures include ordinary write errors and CAS conflicts. They
   * protect the local revision until the user explicitly retries or resolves
   * the conflict. Restore failures are independent and may be cleared by a
   * later successful read of the same latest generation. */
  private readonly saveFailures = new Map<string, Error>();
  private readonly restoreFailures = new Map<string, Error>();
  constructor(private readonly backend: InputDraftStore<Part>, private readonly recovery?: DraftRecoveryStorage) {}
  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener); }
  private notify(): void { for (const listener of this.listeners) { try { listener(); } catch { /* view only */ } } }
  snapshot(): InputDraft<Part> | undefined { return this.current === undefined ? undefined : structuredClone(this.current); }
  token(): { sessionId: string; generation: number; revision: number } | undefined {
    return this.current === undefined ? undefined : { sessionId: this.current.sessionId, generation: this.generation, revision: this.current.revision };
  }
  accepts(token: { sessionId: string; generation: number }): boolean { return token.sessionId === this.current?.sessionId && token.generation === this.generation; }
  error(sessionId = this.current?.sessionId): Error | undefined {
    if (sessionId === undefined) return undefined;
    return this.saveFailures.get(sessionId) ?? this.restoreFailures.get(sessionId);
  }
  loading(): boolean { return this.restoring; }
  /** A pagehide handler cannot wait for IndexedDB. Keep only uncommitted
   * revisions in this tab, including edits queued behind the active write. */
  checkpoint(): void {
    if (!this.recovery) return;
    for (const [sessionId, draft] of this.saved) {
      const baseRevision = this.durableRevisions.get(sessionId);
      if (baseRevision === undefined || draft.revision <= baseRevision) continue;
      const writing = this.writing.get(sessionId);
      const pending: PendingDraft<Part> = { baseRevision, draft, writing: writing?.revision === draft.revision ? undefined : writing };
      this.recovery.setItem(recoveryKey(sessionId), JSON.stringify(pending));
    }
  }
  private recover(sessionId: string, stored: InputDraft<Part> | undefined): InputDraft<Part> | undefined {
    const key = recoveryKey(sessionId);
    const raw = this.recovery?.getItem(key);
    if (raw == null) return stored;
    const { baseRevision, draft, writing } = JSON.parse(raw) as PendingDraft<Part>;
    if (draft?.sessionId !== sessionId || !Number.isSafeInteger(baseRevision) || baseRevision < 0
      || !Number.isSafeInteger(draft.revision) || draft.revision <= baseRevision || typeof draft.text !== 'string'
      || draft.contentParts?.version !== 1 || !Array.isArray(draft.contentParts.parts)) throw new Error('暂存草稿格式无效');
    this.recovery?.removeItem(key);
    if (stored && (stored.revision > draft.revision || sameDraft(stored, draft))) return stored;
    // The active transaction may have committed just after pagehide. Only
    // advance the CAS base if its actual bytes match our own in-flight edit.
    const expected = stored && writing && sameDraft(stored, writing) ? stored.revision : baseRevision;
    this.durableRevisions.set(sessionId, expected);
    this.queueWrite(draft, expected);
    return draft;
  }
  async open(sessionId: string, initial?: { text: string; contentParts?: DraftContent<Part> }): Promise<InputDraft<Part>> {
    const generation = ++this.generation; const edits = this.editSequence;
    const openSequence = (this.openSequences.get(sessionId) ?? 0) + 1; this.openSequences.set(sessionId, openSequence);
    const empty: InputDraft<Part> = { sessionId, revision: 0, text: initial?.text ?? '', contentParts: initial?.contentParts ?? { version: 1, parts: [] }, updatedAt: Date.now() };
    this.current = structuredClone(this.saved.get(sessionId) ?? empty); this.restoring = true; this.notify();
    try {
      await this.writes.get(sessionId)?.catch(() => undefined);
      const stored = await this.backend.getDraft(sessionId);
      const latestOpen = this.openSequences.get(sessionId) === openSequence;
      const currentGeneration = this.generation === generation;
      const local = this.saved.get(sessionId);
      const durableRevision = this.durableRevisions.get(sessionId);
      const hasUnsavedLocal = local !== undefined && (durableRevision === undefined || local.revision > durableRevision);
      const preserveLocal = this.saveFailures.has(sessionId) || hasUnsavedLocal;
      if (latestOpen && currentGeneration) this.restoreFailures.delete(sessionId);
      if (latestOpen && !preserveLocal) {
        this.durableRevisions.set(sessionId, stored?.revision ?? 0);
        const active = currentGeneration && this.current.sessionId === sessionId && this.editSequence === edits;
        const selected = active ? this.recover(sessionId, stored) : stored;
        if (selected !== undefined) {
          this.saved.set(sessionId, structuredClone(selected));
          if (active) this.current = structuredClone(selected);
        }
      }
      return structuredClone(this.saved.get(sessionId) ?? (latestOpen ? stored : undefined) ?? empty);
    } catch (error) {
      if (this.openSequences.get(sessionId) === openSequence && this.generation === generation) this.restoreFailures.set(sessionId, error instanceof Error ? error : new Error('草稿恢复失败'));
      throw error;
    } finally { if (this.generation === generation) { this.restoring = false; this.notify(); } }
  }
  update(text: string, contentParts: DraftContent<Part> = this.current?.contentParts ?? { version: 1, parts: [] }): InputDraft<Part> {
    if (this.current === undefined) throw new Error('草稿尚未选择会话');
    if (this.restoring) throw new Error('草稿正在恢复，请稍候');
    if (contentParts.version !== 1 || !Array.isArray(contentParts.parts)) throw new Error('草稿内容版本无效');
    const previous = this.current;
    const next = { ...previous, revision: previous.revision + 1, text, contentParts: structuredClone(contentParts), updatedAt: Date.now() };
    this.current = next; this.saved.set(next.sessionId, structuredClone(next)); this.editSequence++;
    this.queueWrite(next, previous.revision);
    this.notify(); return structuredClone(next);
  }
  private async persist(draft: InputDraft<Part>, expected: number): Promise<void> {
    this.writing.set(draft.sessionId, draft);
    try {
      await this.backend.putDraft(structuredClone(draft), expected);
      this.durableRevisions.set(draft.sessionId, draft.revision);
    } finally { this.writing.delete(draft.sessionId); }
  }
  private queueWrite(next: InputDraft<Part>, expected: number): void {
    const pending = this.writes.get(next.sessionId) ?? Promise.resolve();
    const write = pending.then(() => this.persist(next, expected));
    this.writes.set(next.sessionId, write);
    void write.catch(error => { this.saveFailures.set(next.sessionId, error instanceof Error ? error : new Error('草稿未保存')); this.notify(); });
  }
  async flush(sessionId = this.current?.sessionId): Promise<void> {
    if (sessionId === undefined) throw new Error('草稿尚未选择会话');
    await this.writes.get(sessionId);
    const error = this.saveFailures.get(sessionId) ?? this.restoreFailures.get(sessionId); if (error !== undefined) throw error;
  }
  clearIfUnchanged(token: { sessionId: string; generation: number; revision: number }): boolean {
    if (!this.accepts(token) || this.current?.revision !== token.revision) return false;
    const mode = this.current?.contentParts.collaborationMode;
    this.update('', { version: 1, parts: [], ...(mode === undefined ? {} : { collaborationMode: mode }) }); return true;
  }
  /** Retry a failed durable save only at the current revision. Native sends
   * are never retried here, and a CAS conflict stays visible until reopened. */
  retrySave(): Promise<void> {
    const draft = this.snapshot(); if (draft === undefined) return Promise.reject(new Error('草稿尚未选择会话'));
    // Enter the same write queue synchronously. Edits accepted while the
    // retry reads IndexedDB must follow this exact revision rather than being
    // chained to the failed write or discarded when the retry finishes.
    const pending = this.writes.get(draft.sessionId) ?? Promise.resolve();
    const write = pending.catch(() => undefined).then(async () => {
      const stored = await this.backend.getDraft(draft.sessionId);
      const expected = stored?.revision ?? 0;
      if (stored && sameDraft(stored, draft)) {
        this.durableRevisions.set(draft.sessionId, draft.revision);
      } else {
        if (expected !== (this.durableRevisions.get(draft.sessionId) ?? 0) || expected >= draft.revision) throw new DraftConflictError();
        await this.persist(draft, expected);
      }
      this.saveFailures.delete(draft.sessionId); this.notify();
    });
    this.writes.set(draft.sessionId, write);
    void write.catch(error => { this.saveFailures.set(draft.sessionId, error instanceof Error ? error : new Error('草稿未保存')); this.notify(); });
    return write;
  }
  /** An explicit conflict choice still uses a fresh CAS. Switching Session
   * while it finishes cannot load this draft into the new Session. */
  resolveConflict(choice: 'local' | 'stored'): Promise<void> {
    const draft = this.snapshot(); const token = this.token();
    if (draft === undefined || token === undefined || this.restoring) return Promise.reject(new Error('草稿正在恢复'));
    this.restoring = true; this.notify();
    const pending = this.writes.get(draft.sessionId) ?? Promise.resolve();
    const write = pending.catch(() => undefined).then(async () => {
      const stored = await this.backend.getDraft(draft.sessionId);
      const expected = stored?.revision ?? 0;
      const selected: InputDraft<Part> = choice === 'local' ? { ...draft, revision: Math.max(draft.revision, expected) + 1, updatedAt: Date.now() }
        : stored ?? { sessionId: draft.sessionId, revision: 0, text: '', contentParts: { version: 1, parts: [] }, updatedAt: Date.now() };
      if (choice === 'local') await this.backend.putDraft(structuredClone(selected), expected);
      this.saved.set(draft.sessionId, structuredClone(selected)); this.durableRevisions.set(draft.sessionId, selected.revision);
      if (this.accepts(token)) { this.current = structuredClone(selected); this.editSequence++; }
      this.saveFailures.delete(draft.sessionId);
    }).catch(error => { this.saveFailures.set(draft.sessionId, error instanceof Error ? error : new Error('草稿冲突未解决')); throw error; })
      .finally(() => { if (this.accepts(token)) this.restoring = false; this.notify(); });
    this.writes.set(draft.sessionId, write); void write.catch(() => undefined); return write;
  }
  replaceFromRemote(persist: (sessionId: string, revision: number) => Promise<InputDraft<Part>>): Promise<void> {
    const token = this.token();
    if (token === undefined || this.restoring) return Promise.reject(new Error('草稿正在恢复'));
    this.restoring = true; this.notify();
    const pending = this.writes.get(token.sessionId) ?? Promise.resolve();
    const write = pending.catch(() => undefined).then(async () => {
      if (!this.accepts(token)) throw new Error('会话已切换，请重新选择草稿');
      const selected = await persist(token.sessionId, token.revision);
      this.saved.set(token.sessionId, structuredClone(selected)); this.durableRevisions.set(token.sessionId, selected.revision);
      if (this.accepts(token)) { this.current = structuredClone(selected); this.editSequence++; }
      this.saveFailures.delete(token.sessionId);
    }).finally(() => { if (this.accepts(token)) this.restoring = false; this.notify(); });
    // A rejected cloud choice has not replaced the local bytes. Keep the
    // prior durability chain usable instead of poisoning later local saves.
    this.writes.set(token.sessionId, write.then(() => undefined, () => pending));
    void write.catch(() => undefined); return write;
  }
}

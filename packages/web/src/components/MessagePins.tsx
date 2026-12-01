import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { messagePinKey, type MessagePin, type StoredEvent } from '@webdcc/protocol';
import { api } from '../lib/api.js';
import { Icon } from './Icon.js';

interface PinContext {
  sessionId: string; entries: MessagePin[]; loading: boolean; busy: boolean; error: string;
  set: (seq: number, pinned: boolean) => Promise<void>; refresh: () => Promise<void>; locate: (seq: number) => Promise<void>;
}
const Pins = createContext<PinContext | null>(null);

export function MessagePinsProvider({ sessionId, onLocate, children }: { sessionId: string; onLocate: (seq: number) => Promise<void>; children: ReactNode }): React.ReactElement {
  const [entries, setEntries] = useState<MessagePin[]>([]);
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const version = useRef(0), alive = useRef(true), sending = useRef(false), refreshPending = useRef(false);
  const channel = useRef<BroadcastChannel | null>(null);
  const refresh = useCallback(async () => {
    const run = ++version.current;
    try { const result = await api.messagePins(sessionId); if (alive.current && run === version.current) { setEntries(result.entries); setError(''); } }
    catch (cause) { if (alive.current && run === version.current) setError(String(cause)); }
    finally { if (alive.current && run === version.current) setLoading(false); }
  }, [sessionId]);
  useEffect(() => {
    alive.current = true; void refresh();
    const focus = (): void => { if (!sending.current) void refresh(); };
    window.addEventListener('focus', focus);
    try {
      channel.current = new BroadcastChannel('webdcc-message-pins');
      channel.current.onmessage = event => {
        if (event.data !== sessionId) return;
        if (sending.current) refreshPending.current = true;
        else void refresh();
      };
    } catch { /* Focus/reload still reads persistent pins if channels are unavailable. */ }
    return () => { alive.current = false; version.current++; window.removeEventListener('focus', focus); channel.current?.close(); channel.current = null; };
  }, [refresh, sessionId]);
  const set = async (seq: number, pinned: boolean): Promise<void> => {
    if (sending.current) return;
    sending.current = true; setBusy(true); setError(''); const run = ++version.current;
    try {
      const result = await api.setMessagePin(sessionId, seq, pinned);
      if (alive.current && run === version.current) { setEntries(result.entries); channel.current?.postMessage(sessionId); }
    } catch (cause) { if (alive.current) setError(cause instanceof Error ? cause.message : String(cause)); }
    finally {
      sending.current = false;
      if (alive.current) {
        setBusy(false);
        if (refreshPending.current) { refreshPending.current = false; void refresh(); }
      }
    }
  };
  return <Pins.Provider value={{ sessionId, entries, loading, busy, error, set, refresh, locate: onLocate }}>{children}</Pins.Provider>;
}

export function MessagePinButton({ event }: { event?: Pick<StoredEvent, 'seq' | 'sessionId' | 'turnId' | 'itemKey' | 'kind'> }): React.ReactElement | null {
  const pins = useContext(Pins);
  if (!pins || !event || event.sessionId !== pins.sessionId) return null;
  const pinned = pins.entries.some(pin => pin.key === messagePinKey(event));
  return <button type="button" className={`btn ghost message-pin-button${pinned ? ' is-pinned' : ''}`} aria-label={pinned ? '取消置顶消息' : '置顶消息'}
    aria-pressed={pinned} title={pinned ? '取消置顶消息' : '置顶消息'} disabled={pins.loading || pins.busy} data-testid="message-pin"
    onClick={() => void pins.set(event.seq, !pinned)}><Icon name="pin" size={13} /><span>{pinned ? '已置顶' : '置顶'}</span></button>;
}

export function PinnedMessages(): React.ReactElement | null {
  const pins = useContext(Pins);
  const [open, setOpen] = useState(false), [locating, setLocating] = useState(false), [error, setError] = useState('');
  const box = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null);
  const close = (): void => { setOpen(false); trigger.current?.focus({ preventScroll: true }); };
  useEffect(() => {
    if (!open) return;
    const pointer = (event: PointerEvent): void => { if (!box.current?.contains(event.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', pointer);
    return () => document.removeEventListener('pointerdown', pointer);
  }, [open]);
  if (!pins || pins.entries.length === 0 && !pins.error) return null;
  const locate = async (pin: MessagePin): Promise<void> => {
    if (locating) return; setLocating(true); setError('');
    try { await pins.locate(pin.seq); setOpen(false); } catch (cause) { setError(String(cause)); }
    finally { setLocating(false); }
  };
  const last = pins.entries.at(-1);
  return <div className="pinned-messages" ref={box} data-testid="pinned-messages" onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); close(); } }}>
    {last ? <div className="pinned-message-bar">
      <button ref={trigger} type="button" className="link-button pinned-count" aria-expanded={open} aria-controls="pinned-message-list" onClick={() => setOpen(value => !value)}><Icon name="pin" size={14} />置顶（{pins.entries.length}）<Icon name={open ? 'chevronUp' : 'chevronDown'} size={12} /></button>
      <button type="button" className="link-button pinned-preview" disabled={locating} title={last.text || '附件消息'} onClick={() => void locate(last)}>{last.text || '附件消息'}</button>
    </div> : null}
    {pins.error || error ? <p className="pin-error" role="alert">{pins.error || error} {pins.error ? <button type="button" className="link-button" disabled={pins.busy} onClick={() => void pins.refresh()}>重新读取置顶</button> : null}</p> : null}
    {open && last ? <div id="pinned-message-list" className="pinned-message-list" aria-label="置顶消息列表">
      {[...pins.entries].reverse().map(pin => <div className="pinned-message-entry" key={pin.key}>
        <button type="button" className="pinned-message-jump" disabled={locating} onClick={() => void locate(pin)}><small>{pin.kind === 'user.message' ? '你的消息' : 'Agent 回答'}</small><span>{pin.text || '附件消息'}{pin.truncated ? '…' : ''}</span><small>定位原消息</small></button>
        <button type="button" className="icon-btn" aria-label="取消置顶消息" disabled={pins.busy} onClick={() => void pins.set(pin.seq, false)}><Icon name="x" size={14} /></button>
      </div>)}
    </div> : null}
  </div>;
}

import { useCallback, useEffect, useRef, useState } from 'react';
import type { WatchdogJob, WatchdogView } from '@webdcc/protocol';

export const watchdogStatus: Record<WatchdogJob['status'], string> = {
  scheduled: '等待恢复', recovering: '正在恢复', recovered: '恢复完成',
  'handed-off': '已交接', cancelled: '已取消', exhausted: '需要手动处理',
};

export function useWatchdog(): { view: WatchdogView | null; error: string | null; refresh: () => Promise<void>; setView: (view: WatchdogView) => void } {
  const [view, updateView] = useState<WatchdogView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(false);
  const generation = useRef(0);
  const request = useRef<AbortController | undefined>(undefined);
  const timer = useRef<number | undefined>(undefined);
  const stop = useCallback(() => {
    generation.current++;
    window.clearTimeout(timer.current);
    request.current?.abort();
    request.current = undefined;
  }, []);
  const refresh = useCallback(async function poll() {
    if (!mounted.current) return;
    stop();
    const version = generation.current;
    const controller = new AbortController();
    request.current = controller;
    try {
      const response = await fetch('/api/watchdog', { credentials: 'same-origin', signal: controller.signal });
      if (!response.ok) throw new Error(`Watchdog 读取失败（HTTP ${response.status}）`);
      const next = await response.json() as WatchdogView;
      if (version === generation.current) { updateView(next); setError(null); }
    } catch (cause) {
      if (version === generation.current) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (version === generation.current) {
        request.current = undefined;
        timer.current = window.setTimeout(poll, 3000);
      }
    }
  }, [stop]);
  const setView = useCallback((next: WatchdogView) => {
    if (!mounted.current) return;
    // A mutation response supersedes even a poll already decoding its body.
    stop();
    updateView(next);
    setError(null);
    timer.current = window.setTimeout(refresh, 3000);
  }, [refresh, stop]);
  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => { mounted.current = false; stop(); };
  }, [refresh, stop]);
  return { view, error, refresh, setView };
}

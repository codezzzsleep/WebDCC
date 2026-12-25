import { useCallback, useEffect, useState } from 'react';
import { api, type SystemMetrics } from '../lib/api.js';
import { Icon } from './Icon.js';

function bytes(value: number): string {
  if (value < 1024) return `${Math.round(value)} B`;
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  return `${(value / 1024 ** 3).toFixed(1)} GB`;
}

function rate(value: number): string {
  if (value < 1024) return `${Math.round(value)} B/s`;
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KB/s`;
  return `${(value / 1024 ** 2).toFixed(1)} MB/s`;
}

function tone(percent: number): string {
  return percent >= 90 ? 'danger' : percent >= 75 ? 'warning' : '';
}

export function ServerMetricsBar(): React.ReactElement | null {
  return <ServerMetricsStatus />;
}

/** 全局服务器状态放在侧栏品牌下方，不遮挡会话内容。 */
export function ServerMetricsStatus({ collapsed = false, onExpand }: { collapsed?: boolean; onExpand?: () => void }): React.ReactElement | null {
  const [metrics, setMetrics] = useState<SystemMetrics | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [retryVersion, setRetryVersion] = useState(0);
  const retry = useCallback(() => { setError(''); setLoading(true); setRetryVersion(value => value + 1); }, []);
  useEffect(() => {
    let alive = true;
    let timer = 0;
    const poll = async (): Promise<void> => {
      let succeeded = false;
      try {
        const next = await api.systemMetrics();
        if (alive) { setMetrics(next); setError(''); succeeded = true; }
      } catch (cause) {
        if (alive) setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (alive) { setLoading(false); if (succeeded) timer = window.setTimeout(() => { void poll(); }, 2000); }
      }
    };
    void poll();
    return () => { alive = false; window.clearTimeout(timer); };
  }, [retryVersion]);
  if (metrics === null) return <section className="server-metrics" aria-label="服务器资源使用情况">
    <p className="muted" role={error ? 'alert' : 'status'}>{error ? `服务器资源读取失败：${error}` : loading ? '正在读取服务器资源…' : '服务器资源暂不可用。'}</p>
    {error ? <button type="button" className="btn small" disabled={loading} onClick={retry}>重试</button> : null}
  </section>;
  if (collapsed) {
    return (
      <button
        type="button"
        className={`server-metrics-collapsed ${tone(metrics.cpu.usagePercent)}`}
        aria-label="查看服务器资源使用情况"
        title={`服务器 · CPU ${metrics.cpu.usagePercent.toFixed(1)}% · 内存 ${metrics.memory.usedPercent.toFixed(1)}%${error ? ` · 更新失败：${error}` : ''}`}
        onClick={() => onExpand?.()}
      >
        <span className="server-metrics-dot" aria-hidden="true" />
        <Icon name="activity" size={18} />
      </button>
    );
  }
  return (
    <section className="server-metrics" aria-label="服务器资源使用情况">
      <button type="button" className="server-metrics-summary" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
        <span className="server-metrics-summary-head">
          <span className={`server-metrics-dot ${tone(Math.max(metrics.cpu.usagePercent, metrics.memory.usedPercent, metrics.disk.usedPercent))}`} aria-hidden="true" />
          <strong>服务器</strong>
          <small>{expanded ? '收起详情' : '查看详情'}</small>
          <Icon name={expanded ? 'chevronUp' : 'chevronDown'} size={13} />
        </span>
        <span className="server-metrics-summary-row server-metrics-summary-tri">
          <span className={`server-metric ${tone(metrics.cpu.usagePercent)}`}><b>CPU</b> {metrics.cpu.usagePercent.toFixed(1)}%</span>
          <span className={`server-metric ${tone(metrics.memory.usedPercent)}`}><b>内存</b> {metrics.memory.usedPercent.toFixed(1)}%</span>
          <span className={`server-metric ${tone(metrics.disk.usedPercent)}`}><b>磁盘</b> {metrics.disk.usedPercent.toFixed(1)}%</span>
        </span>
        <span className="server-metrics-summary-row">
          <span className="server-metric server-metric-network"><b>网络</b><span>↓ {rate(metrics.network.rxBytesPerSec)}</span><span>↑ {rate(metrics.network.txBytesPerSec)}</span></span>
        </span>
      </button>
      {error ? <p role="alert" className="muted">资源更新失败：{error} <button type="button" className="btn small" disabled={loading} onClick={retry}>重试</button></p> : null}
      {expanded ? (
        <div className="server-metrics-details" role="status">
          <div className="server-metrics-detail"><b>CPU</b><span>{metrics.cpu.usagePercent.toFixed(1)}% · 负载 {metrics.cpu.load1.toFixed(2)}</span></div>
          <div className="server-metrics-detail"><b>内存</b><span>{metrics.memory.usedPercent.toFixed(1)}% · {bytes(metrics.memory.usedBytes)}/{bytes(metrics.memory.totalBytes)}</span></div>
          <div className="server-metrics-detail"><b>网络</b><span>↓ {rate(metrics.network.rxBytesPerSec)} · ↑ {rate(metrics.network.txBytesPerSec)}</span></div>
          <div className="server-metrics-detail"><b>磁盘</b><span>{metrics.disk.usedPercent.toFixed(1)}% · 剩余 {bytes(metrics.disk.availableBytes)}</span></div>
          <small className="server-metrics-updated">每 2 秒更新 · {new Date(metrics.at).toLocaleTimeString()}</small>
        </div>
      ) : null}
    </section>
  );
}

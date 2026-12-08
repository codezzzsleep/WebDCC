import { useEffect, useRef, useState } from 'react';
import type { NativeAccountView } from '@webdcc/protocol';
import { api } from '../lib/api.js';
export function DshAccountView(): React.ReactElement {
  const [view, setView] = useState<NativeAccountView>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const generation = useRef(0);
  useEffect(() => () => { generation.current++; }, []);
  return <details><summary>DSH 原生账号与余额</summary>
    <p>读取当前 Host 的原生账号余额；其他 Provider 的账单以对应 Provider 为准。</p>
    <button type="button" className="btn" disabled={busy} onClick={() => {
      const version = ++generation.current; setBusy(true); setError('');
      void api.dshAccountView(navigator.language || 'zh-CN', -new Date().getTimezoneOffset() * 60).then(result => {
        if (generation.current === version) setView(result);
      }).catch(failure => { if (generation.current === version) setError(failure instanceof Error ? failure.message : String(failure)); })
        .finally(() => { if (generation.current === version) setBusy(false); });
    }}>{busy ? '正在读取' : '读取原生账号'}</button>
    {error ? <p role="alert">{error}。先前结果未更新。</p> : null}
    {view === undefined ? null : <>
      <p>Host {view.hostFingerprint.slice(0, 12)} · 读取时间 {view.observedAt}</p>
      <p>{view.credentialState === 'signed-out' ? '原生账号未登录' : '原生报告凭据已保存；有效余额以当前读取为准'}</p>
      {view.balance === null ? <p>原生未提供余额，不能按零余额解释。</p> : view.balance.status === 'failed' ? <p role="status">原生报告余额读取失败，当前余额未知。</p> : <>
        <p>主钱包</p>{view.balance.value.length === 0 ? <p>原生未返回主钱包金额。</p> : <ul>{view.balance.value.map((wallet, index) => <li key={`${wallet.currency}:${index}`}>{wallet.currency} {wallet.balance}</li>)}</ul>}
        <p>奖励钱包</p>{view.balance.bonusWallets.length === 0 ? <p>原生未返回奖励钱包金额。</p> : <ul>{view.balance.bonusWallets.map((wallet, index) => <li key={`${wallet.currency}:${index}`}>{wallet.currency} {wallet.balance}</li>)}</ul>}
      </>}
      <p>余额不代表当前模型或任务已获执行权限；此视图不会自动重试任务。</p>
    </>}
  </details>;
}

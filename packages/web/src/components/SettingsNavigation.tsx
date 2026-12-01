import { Link } from '@tanstack/react-router';
import { store } from '../lib/store.js';
import { Icon } from './Icon.js';

export function SettingsNavigation(): React.ReactElement {
  return <><header className="workspace-topbar"><button type="button" className="icon-btn drawer-toggle" aria-label="会话列表" onClick={() => store.setDrawer(true)}><Icon name="menu" /></button><span>设置</span></header>
    <nav className="settings-navigation" aria-label="设置导航">{([
      ['/settings/providers', 'Agent 与 Provider'], ['/settings/watchdog', 'Watchdog'], ['/settings/extensions', '扩展与交付'],
      ['/settings/diagnostics', '诊断与排查'], ['/settings/capabilities', '原生能力'], ['/settings/native-events', '原生记录'],
    ] as const).map(([to, title]) => <Link key={to} to={to} activeProps={{ className: 'active' }}>{title}</Link>)}</nav></>;
}

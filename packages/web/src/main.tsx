import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { RouterProvider } from '@tanstack/react-router';
import { router } from './App.js';
import 'katex/dist/katex.min.css';
import './index.css';
import './styles/workspace.css';
import { applyTheme, readTheme } from './lib/theme.js';

performance.mark('wdcc:module');
applyTheme(readTheme());
const container = document.getElementById('root');
if (container === null) throw new Error('缺少 #root 容器');
const recovery = (window as Window & { __wdccAppRecovery?: Promise<void> }).__wdccAppRecovery;
// unregister() can wait behind an installing worker's network requests.
// Recovery restores the route synchronously; cleanup must not block the UI.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  void Promise.resolve(recovery).then(() => navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' })).catch(() => undefined);
}
createRoot(container).render(
  <StrictMode>
    <RouterProvider router={router} />
  </StrictMode>,
);

export type Theme = 'light' | 'dark';

const THEME_KEY = 'wdcc:theme';
const DARK_QUERY = '(prefers-color-scheme: dark)';

function notifyThemeChange(): void {
  window.dispatchEvent(new Event('wdcc-theme-change'));
}

/** Subscribe to every theme source normalized by this module. */
export function subscribeTheme(listener: () => void): () => void {
  const onThemeChange = (): void => listener();
  window.addEventListener('wdcc-theme-change', onThemeChange);
  return () => window.removeEventListener('wdcc-theme-change', onThemeChange);
}

window.addEventListener('storage', (event) => {
  if (event.key !== THEME_KEY && event.key !== null) return;
  if (event.newValue === 'light' || event.newValue === 'dark') {
    document.documentElement.dataset.theme = event.newValue;
  } else {
    delete document.documentElement.dataset.theme;
  }
  notifyThemeChange();
});

const systemThemeQuery = window.matchMedia(DARK_QUERY);
systemThemeQuery.addEventListener('change', () => {
  try {
    if (window.localStorage.getItem(THEME_KEY) === null) notifyThemeChange();
  } catch {
    notifyThemeChange();
  }
});

function systemTheme(): Theme {
  return window.matchMedia(DARK_QUERY).matches ? 'dark' : 'light';
}

export function readTheme(): Theme {
  try {
    const saved = window.localStorage.getItem(THEME_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // Use the system preference when storage is unavailable.
  }
  return systemTheme();
}

export function applyTheme(theme: Theme): void {
  let saved: string | null = null;
  let canPersist = true;
  try {
    saved = window.localStorage.getItem(THEME_KEY);
  } catch {
    canPersist = false;
  }

  // Startup calls this with readTheme(). Keep system mode unpinned when there
  // is no saved choice so CSS and media-query consumers follow system changes.
  if (saved !== 'light' && saved !== 'dark' && theme === systemTheme()) {
    delete document.documentElement.dataset.theme;
  } else {
    document.documentElement.dataset.theme = theme;
    if (canPersist) {
      try {
        window.localStorage.setItem(THEME_KEY, theme);
      } catch {
        // The current tab still gets the selected theme.
      }
    }
  }
  notifyThemeChange();
}

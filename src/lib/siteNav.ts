export interface SiteLink {
  id: 'mem20' | 'shop' | 'teamz';
  label: string;
  href: string;
}

export const SITE_LINKS: readonly SiteLink[] = [
  { id: 'mem20', label: 'mem20.com', href: 'https://mem20.com/' },
  { id: 'shop', label: 'shop.mem20.com', href: 'https://shop.mem20.com/' },
  { id: 'teamz', label: 'teamz.mem20.com', href: 'https://teamz.mem20.com/teamz/' },
];

export const THEME_KEY = 'mem20-theme';
export type Theme = 'dark' | 'light';

export interface PillState {
  grounded: boolean;
  text: string;
  title: string;
}

/** Solid = the runner snapshot was fetched and is fresh; dashed = absent or stale. */
export function runnerPill(hasRunner: boolean, stale: boolean): PillState {
  if (!hasRunner) {
    return { grounded: false, text: 'runner not reached', title: 'No runner snapshot has loaded. Agents shown are local to this browser.' };
  }
  if (stale) {
    return { grounded: false, text: 'runner stale', title: 'The last runner snapshot is older than the refresh window.' };
  }
  return { grounded: true, text: 'runner live', title: 'Fleet data comes from the live runner snapshot.' };
}

export function readTheme(): Theme {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    /* storage unavailable: fall through to the system preference */
  }
  return typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

export function applyTheme(theme: Theme, persist: boolean): void {
  document.documentElement.dataset.theme = theme;
  if (!persist) return;
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    /* storage unavailable: the choice applies for this page only */
  }
}

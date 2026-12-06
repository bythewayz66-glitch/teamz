import { useEffect, useState } from 'react';
import { SITE_LINKS, applyTheme, readTheme, runnerPill, type Theme } from '../lib/siteNav';

interface Props {
  hasRunner: boolean;
  stale: boolean;
  /** The workspace's own connection state — the pill must never overclaim. */
  status?: 'connecting' | 'live' | 'offline';
}

export function SiteNav({ hasRunner, stale, status }: Props) {
  const [theme, setTheme] = useState<Theme>(() => readTheme());
  const pill = runnerPill(hasRunner, stale, status);

  useEffect(() => {
    applyTheme(theme, false);
  }, [theme]);

  return (
    <header className="site-nav">
      <a className="site-logo" href="https://teamz.mem20.com/teamz/" aria-label="teamz home">
        <span className="site-logo-mark" aria-hidden="true">t</span>
        <span>teamz</span>
      </a>
      <nav className="site-links" aria-label="mem20 sites">
        {SITE_LINKS.map((l) =>
          l.id === 'teamz' ? (
            <a key={l.id} href={l.href} aria-current="page" className="on">Teamz</a>
          ) : (
            <a key={l.id} href={l.href}>{l.label} <span aria-hidden="true">↗</span></a>
          ),
        )}
      </nav>
      <span className={`site-pill ${pill.grounded ? 'is-solid' : 'is-dashed'}`} role="status" title={pill.title}>
        <span className="site-dot" aria-hidden="true" />
        {pill.text}
      </span>
      <button
        type="button"
        className="site-theme"
        aria-label={theme === 'light' ? 'Switch to dark theme' : 'Switch to light theme'}
        aria-pressed={theme === 'light'}
        onClick={() => {
          const next: Theme = theme === 'light' ? 'dark' : 'light';
          setTheme(next);
          applyTheme(next, true);
        }}
      >
        {theme === 'light' ? '☾' : '☀'}
      </button>
    </header>
  );
}

export function SiteFooter() {
  return (
    <footer className="site-foot">
      <span>teamz · part of the mem20 family · each site stays on its own domain</span>
      <nav aria-label="Footer">
        {SITE_LINKS.map((l) => (
          <a key={l.id} href={l.href}>{l.label}</a>
        ))}
      </nav>
    </footer>
  );
}

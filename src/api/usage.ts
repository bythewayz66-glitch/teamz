import { normalizeUsageDay, type UsageDay } from '../lib/usageLedger';

/**
 * Same-origin proxy on the UI server (deploy/serve_teamz.py), so the
 * browser can reach the runner's usage endpoint without the runner's
 * port being public. Falls back to the direct :8897 URL for local dev,
 * where the UI server has no proxy.
 */
export function usageUrl(): string {
  const origin = window.location.origin;
  if (typeof origin === 'string' && origin !== '' && origin !== 'null') {
    return `${origin}/teamz/api/usage`;
  }
  return usageDirectUrl();
}

/** Direct runner URL, for local dev where the UI server has no proxy. */
export function usageDirectUrl(): string {
  const host = window.location.hostname || '127.0.0.1';
  const proto = window.location.protocol === 'https:' ? 'https:' : 'http:';
  return `${proto}//${host}:8897/usage`;
}

async function fetchJson(url: string): Promise<unknown | null> {
  try {
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!res.ok) return null;
    const type = res.headers.get('content-type') || '';
    if (!type.includes('application/json')) return null;
    return (await res.json()) as unknown;
  } catch {
    return null;
  }
}

/** Today's token totals from the endpoint (read-only). Null when unreachable or malformed. */
export async function fetchUsageDay(): Promise<UsageDay | null> {
  const data = (await fetchJson(usageUrl())) ?? (await fetchJson(usageDirectUrl()));
  if (data === null) return null;
  return normalizeUsageDay(data);
}

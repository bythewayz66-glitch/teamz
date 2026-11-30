import { afterEach, describe, expect, it, vi } from 'vitest';
import { fetchUsageDay } from './usage';

const realFetch = globalThis.fetch;
const realWindow = (globalThis as Record<string, unknown>).window;

afterEach(() => {
  globalThis.fetch = realFetch;
  (globalThis as Record<string, unknown>).window = realWindow;
  vi.restoreAllMocks();
});

const PROXY_URL = 'http://100.87.46.34/teamz/api/usage';
const DIRECT_URL = 'http://100.87.46.34:8897/usage';

function stubWindow() {
  (globalThis as Record<string, unknown>).window = {
    location: {
      hostname: '100.87.46.34',
      protocol: 'http:',
      origin: 'http://100.87.46.34',
    },
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** One response per call, in order; returns the URLs fetch was called with. */
function stubFetchSequence(responses: Response[]) {
  const seen: string[] = [];
  globalThis.fetch = vi.fn(async (url: string | URL) => {
    seen.push(String(url));
    return responses[Math.min(seen.length - 1, responses.length - 1)];
  }) as unknown as typeof fetch;
  return seen;
}

const DAY = {
  date: '2026-11-30',
  calls: 626,
  promptTokens: 4381459,
  completionTokens: 149647,
  totalTokens: 4531106,
  byAgent: {
    'agent-reviewer': { calls: 67, promptTokens: 487023, completionTokens: 14443, totalTokens: 501466 },
  },
};

describe('fetchUsageDay', () => {
  it('reads today from the same-origin proxy', async () => {
    stubWindow();
    const seen = stubFetchSequence([jsonResponse(DAY)]);
    const day = await fetchUsageDay();
    expect(seen).toEqual([PROXY_URL]);
    expect(day?.date).toBe('2026-11-30');
    expect(day?.byAgent['agent-reviewer'].calls).toBe(67);
  });

  it('falls back to the direct endpoint when the proxy answers non-JSON', async () => {
    stubWindow();
    const seen = stubFetchSequence([
      new Response('<!doctype html><html></html>', {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      }),
      jsonResponse(DAY),
    ]);
    const day = await fetchUsageDay();
    expect(seen).toEqual([PROXY_URL, DIRECT_URL]);
    expect(day?.date).toBe('2026-11-30');
  });

  it('returns null when both endpoints are unreachable', async () => {
    stubWindow();
    const seen = stubFetchSequence([jsonResponse({}, 502), jsonResponse({}, 502)]);
    await expect(fetchUsageDay()).resolves.toBeNull();
    expect(seen).toEqual([PROXY_URL, DIRECT_URL]);
  });
});

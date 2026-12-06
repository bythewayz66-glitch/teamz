import { describe, expect, it } from 'vitest';
import { listTools } from './tools';
// The server agent is plain JS and import-safe (it only listens when run
// directly), so the test can read its real registry instead of scraping
// text. This is the drift guard Jesse asked for: the tab and the server
// must carry the same tools, name for name.
// @ts-ignore - agent.mjs is untyped plain JS
import { TOOL_NAMES } from '../../scripts/agent-endpoint/agent.mjs';

describe('tab/server tool parity', () => {
  it('every browser-registry tool exists in the server agent', () => {
    const tab = listTools().map((t) => t.name);
    const missing = tab.filter((n) => !TOOL_NAMES.includes(n));
    expect(missing).toEqual([]);
  });

  it('the server registry has no duplicate tool names and holds 100+', () => {
    expect(new Set(TOOL_NAMES).size).toBe(TOOL_NAMES.length);
    expect(TOOL_NAMES.length).toBeGreaterThanOrEqual(100);
  });
});

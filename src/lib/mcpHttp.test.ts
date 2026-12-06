import { createServer } from 'node:http';
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Persistent MCP server (teamz #27): the endpoint talks to mem20's
 * live MCP server over streamable HTTP instead of spawning a fresh
 * server per toolchest call, with the bridge as the fallback. The MCP
 * server is faked here — a small HTTP server that speaks the protocol
 * (initialize → session id, tools/list, tools/call) and counts requests
 * — and the bridge is faked too, so the tests prove the HTTP path is
 * used first and the fallback only fires when HTTP fails. Env vars are
 * set before the dynamic import because agent.mjs reads them at load.
 */
const dir = mkdtempSync(join(tmpdir(), 'teamz-mcp-http-'));
const logPath = join(dir, 'bridge-log.jsonl');
const fakeBridge = join(dir, 'fake-bridge.mjs');

writeFileSync(
  fakeBridge,
  `import { appendFileSync } from 'node:fs';
let stdin = '';
process.stdin.on('data', (d) => { stdin += d; });
process.stdin.on('end', () => {
  appendFileSync(process.env.FAKE_BRIDGE_LOG, JSON.stringify({ argv: process.argv.slice(2), stdin }) + '\\n');
  if (process.argv[2] === 'search') {
    console.log(JSON.stringify({ tools: [{ name: 'memory_engine_health', domain: 'memory', description: 'bridge health', args: [] }], count: 1, total: 527 }));
  } else {
    console.log(JSON.stringify({ tool: 'memory_engine_health', result: 'bridge fallback health: ok' }));
  }
});
`,
  'utf-8',
);

const TOOLS = [
  { name: 'memory_engine_health', description: 'Report the memory engine state', inputSchema: { type: 'object', properties: {} } },
  { name: 'memory_shared_store', description: 'Store a fact in a shared namespace', inputSchema: { type: 'object', properties: { namespace: { type: 'string' }, content: { type: 'string' } } } },
  { name: 'wikipedia_search', description: 'Search Wikipedia', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
];

let requests = 0;
let failNextCall = false;
let serverDown = false;

const server = createServer((req, res) => {
  requests += 1;
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    if (serverDown) {
      res.writeHead(503);
      res.end('down');
      return;
    }
    const payload = body ? JSON.parse(body) : {};
    if (payload.method === 'initialize') {
      res.setHeader('mcp-session-id', 'fake-session-1');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result: { protocolVersion: '2025-03-26', serverInfo: { name: 'fake-mcp', version: '0' } } }));
      return;
    }
    if (payload.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (payload.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result: { tools: TOOLS } }));
      return;
    }
    if (payload.method === 'tools/call') {
      if (failNextCall) {
        failNextCall = false;
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, error: { code: -32000, message: 'session expired' } }));
        return;
      }
      const name = payload.params?.name;
      if (name === 'memory_engine_health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result: { content: [{ type: 'text', text: 'health: ok, 551 facts' }], isError: false } }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result: { content: [{ type: 'text', text: `Error: no such tool ${name}` }], isError: true } }));
      return;
    }
    res.writeHead(400);
    res.end('unknown method');
  });
});

await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', () => resolve()); });
const port = (server.address() as { port: number }).port;

process.env.MEM20_MCP_HTTP = `http://127.0.0.1:${port}`;
process.env.TOOLCHEST_BRIDGE = fakeBridge;
process.env.TOOLCHEST_PYTHON = process.execPath;
process.env.FAKE_BRIDGE_LOG = logPath;

// agent.mjs ships no types; the dynamic import is untyped on purpose.
// @ts-ignore — no declaration file for the endpoint module
const endpoint = await import('../../scripts/agent-endpoint/agent.mjs');

function bridgeInvocations(): Array<{ argv: string[]; stdin: string }> {
  try {
    return readFileSync(logPath, 'utf-8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

describe('persistent MCP server (teamz #27)', () => {
  it('when HTTP is down, search and call fall back to the bridge', async () => {
    // Runs first: the tool catalog is not cached yet, so the search has
    // to hit HTTP (and fail) before it falls back.
    serverDown = true;
    writeFileSync(logPath, '', 'utf-8');
    const searchOut = await endpoint.runToolchestSearch(JSON.stringify({ query: 'memory' }));
    expect(searchOut).toContain('memory_engine_health');
    const callOut = await endpoint.runToolchestCall(JSON.stringify({ tool: 'memory_engine_health', arguments: {} }));
    expect(callOut).toContain('bridge fallback health: ok');
    expect(bridgeInvocations().length).toBeGreaterThanOrEqual(2);
    serverDown = false;
  });

  it('lists tools over HTTP and caches the catalog', async () => {
    const before = requests;
    const tools = await endpoint.mcpListTools();
    expect(tools.map((t: { name: string }) => t.name)).toEqual([
      'memory_engine_health',
      'memory_shared_store',
      'wikipedia_search',
    ]);
    expect(tools[1].domain).toBe('memory');
    expect(tools[1].args).toEqual(['content', 'namespace']);
    const cached = await endpoint.mcpListTools();
    expect(cached).toBe(tools);
    expect(requests - before).toBeLessThan(5);
  });

  it('calls a tool over HTTP and returns its text', async () => {
    const out = await endpoint.mcpCallTool('memory_engine_health', {});
    expect(out).toBe('health: ok, 551 facts');
  });

  it('a tool the server refuses throws', async () => {
    await expect(endpoint.mcpCallTool('no_such_tool_xyz', {})).rejects.toThrow('no such tool');
  });

  it('a stale session is re-initialized once and the call still succeeds', async () => {
    failNextCall = true;
    const out = await endpoint.mcpCallTool('memory_engine_health', {});
    expect(out).toBe('health: ok, 551 facts');
  });

  it('toolchest_search uses the HTTP catalog first', async () => {
    const out = await endpoint.runToolchestSearch(JSON.stringify({ query: 'memory' }));
    expect(out).toContain('memory_engine_health');
    expect(out).toContain('memory_shared_store');
    expect(out).not.toContain('wikipedia_search');
  });
});

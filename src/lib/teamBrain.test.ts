import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Team brain (teamz #26): the endpoint loads an agent's self-model +
 * memories from mem20 at dispatch and writes the run back after it.
 * The bridge is faked here — a small Node script that answers batch
 * calls from a config file and logs every invocation, so the tests
 * prove what the endpoint asked mem20 for without spawning a server.
 * Env vars are set before the dynamic import because agent.mjs reads
 * them at load.
 */
const dir = mkdtempSync(join(tmpdir(), 'teamz-team-brain-'));
const configPath = join(dir, 'config.json');
const logPath = join(dir, 'log.jsonl');
const fakeBridge = join(dir, 'fake-bridge.mjs');

writeFileSync(
  fakeBridge,
  `import { readFileSync, appendFileSync } from 'node:fs';
const config = JSON.parse(readFileSync(process.env.FAKE_BRIDGE_CONFIG, 'utf-8'));
const log = process.env.FAKE_BRIDGE_LOG;
let stdin = '';
process.stdin.on('data', (d) => { stdin += d; });
process.stdin.on('end', () => {
  appendFileSync(log, JSON.stringify({ argv: process.argv.slice(2), stdin }) + '\\n');
  if (config.fail) { console.error('fake bridge failing on purpose'); process.exit(1); }
  const payload = JSON.parse(stdin || '{}');
  const results = (payload.calls || []).map((call) => {
    if (call.tool === 'self_model_get') return { tool: call.tool, ok: true, result: config.selfModel ?? '' };
    if (call.tool === 'memory_shared_recall') {
      const ns = call.arguments?.namespace ?? '';
      const text = ns.includes('teamz-team') ? (config.teamRecall ?? '') : (config.ownRecall ?? '');
      return { tool: call.tool, ok: true, result: text };
    }
    return { tool: call.tool, ok: true, result: '✅ ok' };
  });
  console.log(JSON.stringify({ results }));
});
`,
  'utf-8',
);

process.env.FAKE_BRIDGE_CONFIG = configPath;
process.env.FAKE_BRIDGE_LOG = logPath;
process.env.TOOLCHEST_BRIDGE = fakeBridge;
process.env.TOOLCHEST_PYTHON = process.execPath;

// agent.mjs ships no types; the dynamic import is untyped on purpose.
// @ts-ignore — no declaration file for the endpoint module
const endpoint = await import('../../scripts/agent-endpoint/agent.mjs');

function writeConfig(config: Record<string, unknown>): void {
  writeFileSync(configPath, JSON.stringify(config), 'utf-8');
  writeFileSync(logPath, '', 'utf-8');
}

function invocations(): Array<{ argv: string[]; stdin: string }> {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

describe('team brain (teamz #26)', () => {
  it('namespaces follow the mem20agentz rule', () => {
    expect(endpoint.teamBrainNamespaceFor('agent-frontend-developer')).toBe('mem20agentz:agent-frontend-developer');
    expect(endpoint.teamBrainNamespaceFor('agent-foo bar')).toBe('mem20agentz:agent-foo-bar');
    expect(endpoint.TEAM_BRAIN_TEAM_NAMESPACE).toBe('mem20agentz:teamz-team');
  });

  it('load composes the self-model state and both recalls into one block', async () => {
    writeConfig({
      selfModel: '',
      ownRecall: 'You fixed the shop checkout on Nov 28.',
      teamRecall: 'The Reviewer approves all releases.',
    });
    const memory = await endpoint.loadTeamMemory(
      { id: 'agent-frontend-developer', name: 'Frontend Developer' },
      'fix the shop checkout',
    );
    expect(memory.hasSelfModel).toBe(false);
    expect(memory.namespace).toBe('mem20agentz:agent-frontend-developer');
    expect(memory.text).toContain('Your memories:');
    expect(memory.text).toContain('You fixed the shop checkout on Nov 28.');
    expect(memory.text).toContain('Team memories:');
    expect(memory.text).toContain('The Reviewer approves all releases.');
    const calls = JSON.parse(invocations()[0].stdin).calls;
    // One self-model get, then one recall per keyword per namespace —
    // the recall filter is a substring match on the whole query, so a
    // sentence as the query matches nothing; keywords match.
    expect(calls.map((c: { tool: string }) => c.tool)).toEqual([
      'self_model_get',
      'memory_shared_recall',
      'memory_shared_recall',
      'memory_shared_recall',
      'memory_shared_recall',
      'memory_shared_recall',
      'memory_shared_recall',
    ]);
    expect(calls[1].arguments.namespace).toBe('mem20agentz:agent-frontend-developer');
    expect(calls[1].arguments.query).toBe('fix');
    expect(calls[2].arguments.namespace).toBe('mem20agentz:teamz-team');
    expect(calls[2].arguments.query).toBe('fix');
    expect(calls[3].arguments.query).toBe('shop');
    expect(calls[5].arguments.query).toBe('checkout');
  });

  it('load parses recall rows into facts, drops metadata and failure replies', async () => {
    writeConfig({
      selfModel: '',
      ownRecall:
        "**Shared Recall: 'gate' from mem20agentz:agent-x** (actor: agent-x)\n\n[2026-11-29T06:42:03] namespace_mem20agentz:agent-x (pri=normal) [AGENT-GENERATED]\n   Confirmed: Gate code: ORBIT-3 (remembered)\n\n[2026-11-29T06:43:20] namespace_mem20agentz:agent-x (pri=normal) [AGENT-GENERATED]\n   I don't remember the gate code.\n\n",
      teamRecall: '',
    });
    const memory = await endpoint.loadTeamMemory({ id: 'agent-x', name: 'X' }, 'what is the gate code');
    expect(memory.text).toContain('Gate code: ORBIT-3');
    expect(memory.text).not.toContain("I don't remember");
    expect(memory.text).not.toContain('(pri=normal)');
    expect(memory.text).not.toContain('Shared Recall:');
  });

  it('recall keywords strip stopwords, dedupe, and cap at three', () => {
    expect(endpoint.recallKeywords('What is the gate code? Answer from what you remember.')).toEqual([
      'gate',
      'code',
      'answer',
    ]);
    expect(endpoint.recallKeywords('fix fix the shop shop checkout')).toEqual(['fix', 'shop', 'checkout']);
    expect(endpoint.recallKeywords('hi')).toEqual([]);
  });

  it('load reports a self-model when one is stored', async () => {
    writeConfig({ selfModel: 'SELFMODEL2 Frontend Developer', ownRecall: '', teamRecall: '' });
    const memory = await endpoint.loadTeamMemory({ id: 'agent-x', name: 'X' }, 'hi');
    expect(memory.hasSelfModel).toBe(true);
    expect(memory.text).toBe('');
  });

  it('empty-store prose is never injected as a memory', async () => {
    writeConfig({
      selfModel: "No self-model found for identity 'agent-x'.",
      ownRecall: 'No memories found in namespace: mem20agentz:agent-x',
      teamRecall: 'Access denied: namespace does not exist; create it with memory_namespace_create first',
    });
    const memory = await endpoint.loadTeamMemory({ id: 'agent-x', name: 'X' }, 'check the gate');
    expect(memory.hasSelfModel).toBe(false);
    expect(memory.text).toBe('');
    expect(memory.missingNamespaces).toEqual(['mem20agentz:teamz-team']);
  });

  it('a failed load never fails the dispatch — it returns an empty block', async () => {
    writeConfig({ fail: true });
    const memory = await endpoint.loadTeamMemory({ id: 'agent-x', name: 'X' }, 'hi');
    expect(memory.text).toBe('');
    expect(memory.hasSelfModel).toBe(false);
  });

  it('the system prompt carries the loaded team memory, right after the identity', () => {
    const prompt = endpoint.buildToolSystemPrompt(
      { id: 'agent-x', name: 'X', systemPrompt: 'You are X.' },
      25,
      ['## Team memory\nYour memories:\nYou fixed the shop checkout.'],
    );
    expect(prompt).toContain('## Team memory — verified facts, use these first');
    expect(prompt).toContain('You fixed the shop checkout.');
    // First, not buried at the end: a cheap model skims an 11k-char
    // prompt and misses a block that comes after the tool inventory.
    expect(prompt.indexOf('## Team memory')).toBeLessThan(prompt.indexOf('## Tools you may call'));
  });

  it('store writes the run to both namespaces and seeds a missing self-model', async () => {
    writeConfig({});
    await endpoint.storeTeamMemory(
      {
        id: 'agent-frontend-developer',
        name: 'Frontend Developer',
        skills: [{ key: 'frontend', label: 'Frontend', level: 5 }],
      },
      { summary: 'Fixed the shop checkout; verified live.', needsSelfModel: true, missingNamespaces: [] },
    );
    const calls = JSON.parse(invocations()[0].stdin).calls;
    expect(calls.map((c: { tool: string }) => c.tool)).toEqual([
      'memory_shared_store',
      'memory_shared_store',
      'self_model_create',
    ]);
    expect(calls[0].arguments.namespace).toBe('mem20agentz:agent-frontend-developer');
    expect(calls[0].arguments.epistemic_status).toBe('agent_generated');
    expect(calls[1].arguments.namespace).toBe('mem20agentz:teamz-team');
    expect(calls[2].arguments.identity).toBe('agent-frontend-developer');
    expect(calls[2].arguments.capabilities).toContain('Frontend');
  });

  it('store creates namespaces that do not exist yet, team first with a wildcard ACL', async () => {
    writeConfig({});
    await endpoint.storeTeamMemory(
      { id: 'agent-new', name: 'New' },
      {
        summary: 'Did a thing.',
        needsSelfModel: false,
        missingNamespaces: ['mem20agentz:agent-new', 'mem20agentz:teamz-team'],
      },
    );
    const calls = JSON.parse(invocations()[0].stdin).calls;
    expect(calls[0].tool).toBe('memory_namespace_create');
    expect(calls[0].arguments).toEqual({
      namespace: 'mem20agentz:agent-new',
      owner: 'agent-new',
      actor: 'agent-new',
      acl: {},
    });
    expect(calls[1].tool).toBe('memory_namespace_create');
    expect(calls[1].arguments).toEqual({
      namespace: 'mem20agentz:teamz-team',
      owner: 'teamz',
      actor: 'agent-new',
      acl: { '*': 'write' },
    });
  });

  it('store with an empty summary calls nothing', async () => {
    writeConfig({});
    await endpoint.storeTeamMemory({ id: 'agent-x', name: 'X' }, { summary: '   ', needsSelfModel: false });
    expect(invocations()).toHaveLength(0);
  });

  it('store skips a reply that says the run failed — a failed run must not become a memory', async () => {
    writeConfig({});
    await endpoint.storeTeamMemory(
      { id: 'agent-x', name: 'X' },
      { summary: "I don't remember the gate code. My shared recall came back empty.", needsSelfModel: false },
    );
    expect(invocations()).toHaveLength(0);
  });

  it('usage writes a one-line usage fact to both namespaces with the usage tag', async () => {
    writeConfig({});
    await endpoint.storeTeamUsage(
      { id: 'agent-x', name: 'X' },
      { iterations: 3, tools: 'wikipedia', tokensIn: 100, tokensOut: 50, ms: 1234, outcome: 'ok', missingNamespaces: [] },
    );
    const calls = JSON.parse(invocations()[0].stdin).calls;
    expect(calls.map((c: { tool: string }) => c.tool)).toEqual(['memory_shared_store', 'memory_shared_store']);
    expect(calls[0].arguments.namespace).toBe('mem20agentz:agent-x');
    expect(calls[1].arguments.namespace).toBe('mem20agentz:teamz-team');
    expect(calls[0].arguments.tags).toBe('teamz,usage');
    expect(calls[0].arguments.epistemic_status).toBe('agent_generated');
    expect(calls[0].arguments.content).toMatch(
      /^usage \S+ agent=agent-x iterations=3 tools=wikipedia tokens_in=100 tokens_out=50 ms=1234 outcome=ok$/,
    );
  });

  it('usage creates missing namespaces first, same as the episodic store', async () => {
    writeConfig({});
    await endpoint.storeTeamUsage(
      { id: 'agent-new', name: 'New' },
      {
        iterations: 1,
        tools: 'none',
        tokensIn: 10,
        tokensOut: 5,
        ms: 100,
        outcome: 'ok',
        missingNamespaces: ['mem20agentz:agent-new', 'mem20agentz:teamz-team'],
      },
    );
    const calls = JSON.parse(invocations()[0].stdin).calls;
    expect(calls.map((c: { tool: string }) => c.tool)).toEqual([
      'memory_namespace_create',
      'memory_namespace_create',
      'memory_shared_store',
      'memory_shared_store',
    ]);
  });

  it('usage is stored even for a failed outcome — a failed run still spent tokens', async () => {
    writeConfig({});
    await endpoint.storeTeamUsage(
      { id: 'agent-x', name: 'X' },
      { iterations: 0, tools: 'none', tokensIn: 42, tokensOut: 0, ms: 900, outcome: 'failed', missingNamespaces: [] },
    );
    const calls = JSON.parse(invocations()[0].stdin).calls;
    expect(calls).toHaveLength(2);
    expect(calls[0].arguments.content).toContain('outcome=failed');
    expect(calls[0].arguments.content).toContain('tokens_in=42');
  });
});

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
    if (call.tool === 'memory_recall') return { tool: call.tool, ok: true, result: config.ledgerRecall ?? '' };
    if (call.tool === 'memory_recall_semantic') return { tool: call.tool, ok: true, result: config.semanticRecall ?? '' };
    if (call.tool === 'memory_recall_graph') return { tool: call.tool, ok: true, result: config.graphRecall ?? '' };
    if (call.tool === 'memory_list_simulated') return { tool: call.tool, ok: true, result: config.simulatedList ?? '' };
    if (call.tool === 'memory_get_pinned_block') return { tool: call.tool, ok: true, result: config.pinnedBlock ?? '' };
    if (call.tool === 'memory_store') return { tool: call.tool, ok: true, result: 'Stored in mem20 memory: [teamz:agent-x] ok' };
    if (call.tool === 'memory_simulate_store') return { tool: call.tool, ok: true, result: 'Stored SIMULATED fact (partition=simulated, id=x). It is NOT in grounded memory' };
    if (call.tool === 'self_model_create') return { tool: call.tool, ok: true, result: 'Self-model recorded\\nIdentity: agent-x' };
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
    // One self-model get, then one recall per keyword for the agent's
    // own record, then one per keyword for the shared team namespace —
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
    expect(calls[2].arguments.query).toBe('shop');
    expect(calls[3].arguments.query).toBe('checkout');
    expect(calls[4].arguments.namespace).toBe('mem20agentz:teamz-team');
    expect(calls[4].arguments.query).toBe('fix');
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

describe('memory-method diversity (teamz #33)', () => {
  it('memoryMethodFor defaults to namespaces when absent or unknown', () => {
    expect(endpoint.memoryMethodFor({ id: 'agent-x' })).toBe('namespaces');
    expect(endpoint.memoryMethodFor({ id: 'agent-x', memoryMethod: 'graph' })).toBe('graph');
    expect(endpoint.memoryMethodFor({ id: 'agent-x', memoryMethod: 'not-a-method' })).toBe('namespaces');
    expect(endpoint.MEMORY_METHODS).toEqual(['namespaces', 'ledger', 'self-model', 'semantic', 'graph', 'simulated', 'pinned']);
  });

  it('ledger store writes the run to the agent ledger category, plus the shared team namespace', async () => {
    writeConfig({});
    await endpoint.storeTeamMemory(
      { id: 'agent-writer', name: 'Writer', memoryMethod: 'ledger' },
      { summary: 'Wrote the launch post.', needsSelfModel: false, missingNamespaces: [] },
    );
    const calls = JSON.parse(invocations()[0].stdin).calls;
    expect(calls.map((c: { tool: string }) => c.tool)).toEqual(['memory_store', 'memory_shared_store']);
    expect(calls[0].arguments).toEqual({
      content: 'Wrote the launch post.',
      epistemic_status: 'agent_generated',
      category: 'teamz:agent-writer',
      tags: 'teamz,agent-writer',
    });
    expect(calls[1].arguments.namespace).toBe('mem20agentz:teamz-team');
  });

  it('simulated store writes a sandbox record under the agent topic, plus the team namespace', async () => {
    writeConfig({});
    await endpoint.storeTeamMemory(
      { id: 'agent-biz', name: 'Biz', memoryMethod: 'simulated' },
      { summary: 'Hypothesis: the $18k tier sells first.', needsSelfModel: false, missingNamespaces: [] },
    );
    const calls = JSON.parse(invocations()[0].stdin).calls;
    expect(calls.map((c: { tool: string }) => c.tool)).toEqual(['memory_simulate_store', 'memory_shared_store']);
    expect(calls[0].arguments.topic).toBe('teamz:agent-biz');
    expect(calls[0].arguments.epistemic_status).toBe('agent_generated');
  });

  it('pinned store writes the latest run as the agent runbook block, plus the team namespace', async () => {
    writeConfig({});
    await endpoint.storeTeamMemory(
      { id: 'agent-gov', name: 'Gov', memoryMethod: 'pinned' },
      { summary: 'Checked the release gate; it holds.', needsSelfModel: false, missingNamespaces: [] },
    );
    const calls = JSON.parse(invocations()[0].stdin).calls;
    expect(calls.map((c: { tool: string }) => c.tool)).toEqual(['memory_pin_block', 'memory_shared_store']);
    expect(calls[0].arguments.block_id).toBe('teamz-latest:agent-gov');
    expect(calls[0].arguments.content).toBe('Checked the release gate; it holds.');
  });

  it('graph and semantic stores write through the ledger — those methods are read-only', async () => {
    writeConfig({});
    await endpoint.storeTeamMemory(
      { id: 'agent-eng', name: 'Eng', memoryMethod: 'graph' },
      { summary: 'Fixed the runner tick.', needsSelfModel: false, missingNamespaces: [] },
    );
    let calls = JSON.parse(invocations()[0].stdin).calls;
    expect(calls[0].tool).toBe('memory_store');
    expect(calls[0].arguments.category).toBe('teamz:agent-eng');
    writeConfig({});
    await endpoint.storeTeamMemory(
      { id: 'agent-res', name: 'Res', memoryMethod: 'semantic' },
      { summary: 'Found the pricing page.', needsSelfModel: false, missingNamespaces: [] },
    );
    calls = JSON.parse(invocations()[0].stdin).calls;
    expect(calls[0].tool).toBe('memory_store');
    expect(calls[0].arguments.category).toBe('teamz:agent-res');
  });

  it('ledger load recalls the agent category, not its namespace', async () => {
    writeConfig({
      selfModel: '',
      ledgerRecall: 'Drafted the pricing announcement on Nov 29.',
      teamRecall: 'The Reviewer approves all releases.',
    });
    const memory = await endpoint.loadTeamMemory(
      { id: 'agent-writer', name: 'Writer', memoryMethod: 'ledger' },
      'pricing announcement',
    );
    expect(memory.text).toContain('Drafted the pricing announcement on Nov 29.');
    expect(memory.text).toContain('Team memories:');
    const calls = JSON.parse(invocations()[0].stdin).calls;
    expect(calls[0].tool).toBe('self_model_get');
    expect(calls[1].tool).toBe('memory_recall');
    expect(calls[1].arguments.category).toBe('teamz:agent-writer');
    expect(calls.slice(2).every((c: { tool: string }) => c.tool === 'memory_shared_recall')).toBe(true);
    expect(calls.slice(2).every((c: { arguments: { namespace: string } }) => c.arguments.namespace === 'mem20agentz:teamz-team')).toBe(true);
  });

  it('self-model load injects the identity block as the agent record', async () => {
    writeConfig({
      selfModel: 'Identity: agent-lead — capabilities: project management, orchestration.',
      teamRecall: '',
    });
    const memory = await endpoint.loadTeamMemory(
      { id: 'agent-lead', name: 'Lead', memoryMethod: 'self-model' },
      'hi',
    );
    expect(memory.hasSelfModel).toBe(true);
    expect(memory.text).toContain('Your self-model:');
    expect(memory.text).toContain('capabilities: project management, orchestration.');
    const calls = JSON.parse(invocations()[0].stdin).calls;
    expect(calls.map((c: { tool: string }) => c.tool)).toEqual(['self_model_get']);
  });

  it('simulated load keeps only the agent own-topic rows from the sandbox list', async () => {
    writeConfig({
      selfModel: '',
      simulatedList: 'teamz:agent-biz Hypothesis: the $18k tier sells first.\nteamz:agent-other Some other agent idea.',
      teamRecall: '',
    });
    const memory = await endpoint.loadTeamMemory(
      { id: 'agent-biz', name: 'Biz', memoryMethod: 'simulated' },
      'pricing',
    );
    expect(memory.text).toContain('Hypothesis: the $18k tier sells first.');
    expect(memory.text).not.toContain('Some other agent idea.');
    const calls = JSON.parse(invocations()[0].stdin).calls;
    expect(calls[1].tool).toBe('memory_list_simulated');
  });

  it('pinned load reads the agent latest-run block', async () => {
    writeConfig({
      selfModel: '',
      pinnedBlock: 'Checked the release gate; it holds.',
      teamRecall: '',
    });
    const memory = await endpoint.loadTeamMemory(
      { id: 'agent-gov', name: 'Gov', memoryMethod: 'pinned' },
      'release gate',
    );
    expect(memory.text).toContain('Checked the release gate; it holds.');
    const calls = JSON.parse(invocations()[0].stdin).calls;
    expect(calls[1].tool).toBe('memory_get_pinned_block');
    expect(calls[1].arguments.block_id).toBe('teamz-latest:agent-gov');
  });

  it('isStoreSuccess counts every mem20 store family, not just the ✅ ones', () => {
    expect(endpoint.isStoreSuccess('✅ Namespace created')).toBe(true);
    expect(endpoint.isStoreSuccess('✅ Pinned: teamz-latest:agent-x (True)')).toBe(true);
    expect(endpoint.isStoreSuccess('Stored in mem20 memory: [teamz:agent-x] Did a thing.')).toBe(true);
    expect(endpoint.isStoreSuccess('Stored SIMULATED fact (partition=simulated, id=x). It is NOT in grounded memory')).toBe(true);
    expect(endpoint.isStoreSuccess('Self-model recorded\nIdentity: agent-x')).toBe(true);
    expect(endpoint.isStoreSuccess('Error storing memory: access denied')).toBe(false);
    expect(endpoint.isStoreSuccess('Access denied: namespace does not exist')).toBe(false);
    expect(endpoint.isStoreSuccess('')).toBe(false);
  });

  it('usage carries the composed sizes when given (teamz #30 accounting)', async () => {
    writeConfig({});
    await endpoint.storeTeamUsage(
      { id: 'agent-x', name: 'X' },
      { iterations: 1, tools: 'none', tokensIn: 100, tokensOut: 20, ms: 500, outcome: 'ok', missingNamespaces: [], sysChars: 11725, promptChars: 800 },
    );
    const calls = JSON.parse(invocations()[0].stdin).calls;
    expect(calls[0].arguments.content).toContain('sys_chars=11725');
    expect(calls[0].arguments.content).toContain('prompt_chars=800');
  });

  it('usage for a non-namespaces method writes only to the team namespace', async () => {
    writeConfig({});
    await endpoint.storeTeamUsage(
      { id: 'agent-eng', name: 'Eng', memoryMethod: 'graph' },
      { iterations: 2, tools: 'calculator', tokensIn: 80, tokensOut: 20, ms: 500, outcome: 'ok', missingNamespaces: [] },
    );
    const calls = JSON.parse(invocations()[0].stdin).calls;
    expect(calls).toHaveLength(1);
    expect(calls[0].tool).toBe('memory_shared_store');
    expect(calls[0].arguments.namespace).toBe('mem20agentz:teamz-team');
    expect(calls[0].arguments.tags).toBe('teamz,usage');
  });
});

describe('truth-check (verify with mem20)', () => {
  it('verifyStoredContent matches the stored fact in a recall, whitespace-insensitive', () => {
    expect(
      endpoint.verifyStoredContent(
        "[2026-11-29T06:42:03] namespace_mem20agentz:teamz-team (pri=normal) [AGENT-GENERATED]\n   Fixed the shop checkout; verified live.",
        'Fixed the shop checkout; verified live.',
      ),
    ).toBe(true);
    expect(endpoint.verifyStoredContent('Something unrelated entirely.', 'Fixed the shop checkout; verified live.')).toBe(false);
    expect(endpoint.verifyStoredContent('', 'Fixed the shop checkout; verified live.')).toBe(false);
    // A fingerprint too short to be distinctive proves nothing.
    expect(endpoint.verifyStoredContent('Did it.', 'Did it.')).toBe(false);
    // Line breaks in the recall do not hide the fact.
    expect(
      endpoint.verifyStoredContent('Fixed the shop\ncheckout; verified live.', 'Fixed the shop checkout; verified live.'),
    ).toBe(true);
  });

  it('store returns verified=true when the team-namespace read-back contains the stored fact', async () => {
    writeConfig({
      teamRecall:
        "[2026-11-29T06:42:03] namespace_mem20agentz:teamz-team (pri=normal) [AGENT-GENERATED]\n   Fixed the shop checkout; verified live.",
    });
    const result = await endpoint.storeTeamMemory(
      { id: 'agent-x', name: 'X' },
      { summary: 'Fixed the shop checkout; verified live.', needsSelfModel: false, missingNamespaces: [] },
    );
    expect(result).toEqual({ stored: 2, verified: true });
  });

  it('store returns verified=false when the read-back does not contain the stored fact', async () => {
    writeConfig({ teamRecall: 'Something unrelated entirely.' });
    const result = await endpoint.storeTeamMemory(
      { id: 'agent-x', name: 'X' },
      { summary: 'Fixed the shop checkout; verified live.', needsSelfModel: false, missingNamespaces: [] },
    );
    expect(result).toEqual({ stored: 2, verified: false });
  });

  it('store verifies against the shared team namespace with a keyword from the stored content', async () => {
    writeConfig({ teamRecall: 'Fixed the shop checkout; verified live.' });
    await endpoint.storeTeamMemory(
      { id: 'agent-x', name: 'X' },
      { summary: 'Fixed the shop checkout; verified live.', needsSelfModel: false, missingNamespaces: [] },
    );
    // First invocation is the store batch; the second is the
    // verification read-back — one recall, team namespace, keyword.
    expect(invocations()).toHaveLength(2);
    const verifyCalls = JSON.parse(invocations()[1].stdin).calls;
    expect(verifyCalls).toEqual([
      {
        tool: 'memory_shared_recall',
        arguments: { namespace: 'mem20agentz:teamz-team', query: 'fixed', actor: 'agent-x', k: 5 },
      },
    ]);
  });

  it('store returns null and calls nothing when there is nothing to verify', async () => {
    writeConfig({});
    const empty = await endpoint.storeTeamMemory({ id: 'agent-x', name: 'X' }, { summary: '   ', needsSelfModel: false });
    expect(empty).toBeNull();
    const failed = await endpoint.storeTeamMemory(
      { id: 'agent-x', name: 'X' },
      { summary: "I couldn't do it.", needsSelfModel: false },
    );
    expect(failed).toBeNull();
    expect(invocations()).toHaveLength(0);
  });

  it('usage carries mem20_verified when passed, and omits it when not passed', async () => {
    writeConfig({});
    await endpoint.storeTeamUsage(
      { id: 'agent-x', name: 'X' },
      { iterations: 3, tools: 'wikipedia', tokensIn: 100, tokensOut: 50, ms: 1234, outcome: 'ok', missingNamespaces: [], mem20Verified: 'true' },
    );
    let calls = JSON.parse(invocations()[0].stdin).calls;
    expect(calls[0].arguments.content).toContain('outcome=ok mem20_verified=true');
    writeConfig({});
    await endpoint.storeTeamUsage(
      { id: 'agent-x', name: 'X' },
      { iterations: 3, tools: 'wikipedia', tokensIn: 100, tokensOut: 50, ms: 1234, outcome: 'ok', missingNamespaces: [] },
    );
    calls = JSON.parse(invocations()[0].stdin).calls;
    expect(calls[0].arguments.content).not.toContain('mem20_verified');
  });
});

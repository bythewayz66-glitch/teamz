/**
 * Stub test for scripts/meeting-dispatch.mjs — no jnet1, no model.
 *
 * Spins up a local HTTP server that captures the /chat request the
 * dispatcher sends, answers with a canned { reply }, and asserts:
 *   1. the request shape matches the runner's buildAgentRequest
 *      (agent record verbatim from the roster, Build Room channel,
 *      directed: true, messages[0] = the prompt);
 *   2. the dispatcher prints the reply back as JSON;
 *   3. an unknown agent id fails with a JSON error, not a crash.
 *
 * Run: node scripts/meeting-dispatch.test.mjs
 */
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const dir = mkdtempSync(join(tmpdir(), 'meeting-dispatch-test-'));
const statePath = join(dir, 'state.json');
writeFileSync(
  statePath,
  JSON.stringify({
    agents: [
      {
        id: 'agent-senior-project-manager',
        name: 'Senior Project Manager',
        endpointUrl: 'http://127.0.0.1:8897/chat',
        model: 'deepseek-ai/DeepSeek-V4-Flash-0731',
        provider: 'deepinfra',
        systemPrompt: 'You are Senior Project Manager.',
        skills: [{ key: 'project-mgmt', label: 'Project Management', level: 5 }],
        permissions: ['shell', 'stage_patch'],
        memoryMethod: 'self-model',
      },
    ],
  }),
);

let captured = null;
const server = createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    captured = JSON.parse(body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ reply: 'STUB REPLY: here is the brief answer.' }));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

function runDispatcher(job) {
  const jobPath = join(dir, `job-${Date.now()}.json`);
  writeFileSync(jobPath, JSON.stringify(job));
  return new Promise((resolve) => {
    execFile(
      'node',
      [new URL('./meeting-dispatch.mjs', import.meta.url).pathname, jobPath],
      {
        env: {
          ...process.env,
          MEETING_DISPATCH_STATE: statePath,
          MEETING_DISPATCH_CHAT_URL: `http://127.0.0.1:${port}/chat`,
        },
      },
      (err, stdout, stderr) => resolve({ err, stdout, stderr }),
    );
  });
}

// 1 + 2. Happy path: shape + reply round-trip.
const ok = await runDispatcher({
  agentId: 'agent-senior-project-manager',
  prompt: 'MEETING BRIEF — TEST',
  label: 'brief',
});
assert.equal(ok.err, null, `dispatcher failed: ${ok.stderr}`);
const out = JSON.parse(ok.stdout);
assert.equal(out.agentId, 'agent-senior-project-manager');
assert.equal(out.reply, 'STUB REPLY: here is the brief answer.');
assert.equal(typeof out.ms, 'number');
assert.equal(captured.agent.id, 'agent-senior-project-manager');
assert.equal(captured.agent.systemPrompt, 'You are Senior Project Manager.');
assert.equal(captured.agent.provider, 'deepinfra');
assert.deepEqual(captured.agent.permissions, ['shell', 'stage_patch']);
assert.deepEqual(captured.messages, [{ role: 'user', content: 'MEETING BRIEF — TEST' }]);
assert.equal(captured.channel.id, 'conv-build-room');
assert.equal(captured.directed, true);

// 3. Unknown agent fails cleanly.
const bad = await runDispatcher({ agentId: 'agent-nope', prompt: 'hi' });
assert.notEqual(bad.err, null, 'unknown agent should exit non-zero');
assert.match(JSON.parse(bad.stdout).error, /no agent agent-nope/);

server.close();
console.log('meeting-dispatch stub test: OK (shape + reply + unknown-agent failure)');

#!/usr/bin/env node
/**
 * meeting-dispatch — the jnet1 half of async meeting attendance.
 *
 * Why this file exists on jnet1 instead of the watcher POSTing from
 * the Muse VM: the watcher proved (Dec 2, 2026) that a POST to
 * 127.0.0.1:8897/chat through the adb relay DOES reach the agent —
 * the Senior Project Manager answered a TEST brief in 34s — but the
 * reply never made it back: the relay tunnel drops while the model
 * thinks, so the caller sees "fetch failed" for a dispatch that
 * actually succeeded. The runner never hits this because it POSTs
 * from localhost. So the POST must happen on jnet1, next to the
 * endpoint. This script is that POST: small, standalone (node only,
 * no deps, no bundle), run over SSH with a brief-job JSON file.
 *
 * Usage (on jnet1):
 *   node meeting-dispatch.mjs /tmp/meeting-job-<id>.json
 *
 * Job file: { "agentId": "agent-senior-project-manager",
 *             "prompt": "MEETING BRIEF — ...", "label": "brief" }
 * Stdout on success: { "agentId": ..., "reply": "...", "ms": N }
 * Stdout on failure: { "error": "..." } with a non-zero exit.
 *
 * The /chat request shape below is the runner's buildAgentRequest
 * (scripts/runner-lib.ts) copied as plain JS — the two must stay in
 * sync; the shape is asserted by scripts/meeting-dispatch.test.mjs.
 * The roster comes from the live runner state, so the agent record
 * (systemPrompt, skills, permissions, provider) is always the real
 * one — never a hand-written copy.
 *
 * Env overrides (tests only):
 *   MEETING_DISPATCH_STATE — roster path (default /var/lib/teamz-runner/state.json)
 *   MEETING_DISPATCH_CHAT_URL — /chat URL (default http://127.0.0.1:8897/chat)
 */

import { readFileSync } from 'node:fs';

const STATE_PATH = process.env.MEETING_DISPATCH_STATE ?? '/var/lib/teamz-runner/state.json';
const CHAT_URL = process.env.MEETING_DISPATCH_CHAT_URL ?? 'http://127.0.0.1:8897/chat';
const BUILD_ROOM_CHANNEL_ID = 'conv-build-room';
const TIMEOUT_MS = 330_000;

function fail(message) {
  console.log(JSON.stringify({ error: message }));
  process.exit(1);
}

/** parseAgentReply from scripts/runner-lib.ts, as plain JS. */
function parseReply(payload) {
  if (typeof payload === 'string') return payload;
  if (!payload || typeof payload !== 'object') throw new Error('agent returned an empty or non-JSON response');
  for (const key of ['reply', 'text', 'message', 'content', 'output']) {
    if (typeof payload[key] === 'string') return payload[key];
  }
  const choice = payload.choices?.[0]?.message?.content;
  if (typeof choice === 'string') return choice;
  const delta = payload.delta?.content;
  if (typeof delta === 'string') return delta;
  if (Array.isArray(payload.content)) {
    const textBlock = payload.content.find((b) => typeof b?.text === 'string');
    if (textBlock) return textBlock.text;
  }
  throw new Error('agent replied, but the response did not contain readable text');
}

async function main() {
  const jobPath = process.argv[2];
  if (!jobPath) fail('usage: meeting-dispatch.mjs <job-json-path>');
  let job;
  try {
    job = JSON.parse(readFileSync(jobPath, 'utf-8'));
  } catch (err) {
    fail(`cannot read job file: ${err.message}`);
  }
  if (!job.agentId || typeof job.prompt !== 'string' || !job.prompt.trim()) {
    fail('job needs agentId and a non-empty prompt');
  }

  let state;
  try {
    state = JSON.parse(readFileSync(STATE_PATH, 'utf-8'));
  } catch (err) {
    fail(`cannot read roster ${STATE_PATH}: ${err.message}`);
  }
  const agent = (state.agents ?? []).find((a) => a.id === job.agentId);
  if (!agent) fail(`no agent ${job.agentId} in the live roster`);

  // The runner's buildAgentRequest shape (scripts/runner-lib.ts).
  const body = {
    agent: {
      id: agent.id,
      name: agent.name,
      model: agent.model ?? '',
      provider: agent.provider ?? '',
      systemPrompt: agent.systemPrompt ?? '',
      skills: agent.skills ?? [],
      permissions: agent.permissions ?? [],
      memoryMethod: agent.memoryMethod ?? 'namespaces',
      maxIterations: agent.maxIterations ?? null,
    },
    messages: [{ role: 'user', content: job.prompt }],
    channel: { id: BUILD_ROOM_CHANNEL_ID, name: BUILD_ROOM_CHANNEL_ID, members: [] },
    directed: true,
  };

  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let res;
  try {
    res = await fetch(CHAT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (err) {
    fail(`${agent.name} dispatch failed: ${err.message}`);
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    fail(`${agent.name} replied ${res.status} ${res.statusText}${detail ? ` — ${detail.slice(0, 240)}` : ''}`);
  }
  const contentType = res.headers.get('content-type') ?? '';
  let reply;
  try {
    reply = parseReply(contentType.includes('application/json') ? await res.json() : (await res.text()).trim());
  } catch (err) {
    fail(err.message);
  }
  if (!reply.trim()) fail(`${agent.name} returned an empty reply`);
  console.log(JSON.stringify({ agentId: agent.id, reply, ms: Date.now() - started }));
}

main();

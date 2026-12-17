/**
 * teamz-agent — a real agent endpoint for the headless Teamz runner,
 * WITH tools.
 *
 * The runner (scripts/runner.ts, runner-lib.ts) POSTs the Teamz wire format
 * to an agent's endpointUrl:
 *
 *   POST /chat
 *   { agent: { id, name, model, systemPrompt },
 *     messages: [{ role: 'user'|'assistant', content, authorName? }],
 *     channel: { id, name, members: [] },
 *     directed?: true }
 *
 * and accepts any of {reply}/{text}/{message}/{content}/{output}, an
 * OpenAI choices[0].message.content body, or plain text (see
 * parseAgentReply in runner-lib.ts). This service answers with
 * `{ "reply": "<text>" }`.
 *
 * ---------------------------------------------------------------------------
 * Tools — the fix for "I don't have the ability to invoke external tools".
 * ---------------------------------------------------------------------------
 *
 * The first version of this endpoint was a single-shot chat call: it
 * forwarded agent.systemPrompt verbatim to Pollinations and returned the
 * raw reply, so the model truthfully said it could not invoke tools.
 *
 * This version ports the Teamz UI's tool loop (src/lib/toolLoop.ts +
 * src/lib/tools.ts) to Node, as plain JavaScript — no TypeScript imports
 * from the UI. Same design, same contract:
 *
 *   • The system prompt is rebuilt as identity + tool inventory +
 *     native tool-calling instructions (teamz #23): the model calls
 *     the functions sent in the request and answers in plain text.
 *     The strict-JSON action contract is only the fallback for
 *     models that answer in text (mem20agentz shape):
 *       {"action": "tool", "tool": "<name>", "args": "<string>"}
 *       {"action": "final", "final": "<reply to the user>"}
 *   • A native tool call is dispatched directly from the call (name
 *     + arguments) — no JSON round-trip. parseAction handles the
 *     text fallback: it regex-extracts the first {...}, JSON-parses
 *     it, and falls back to treating raw text as the final answer —
 *     prose is never an error and a JSON blob is never shown to the
 *     user. The transcript carries real tool-call history (assistant
 *     tool_calls + `tool` role messages) so the provider's native
 *     machinery works turn after turn.
 *   • executeTool runs the tool (never throws: unknown tools and
 *     failures come back as observations), the observation is fed back,
 *     and the loop continues, bounded by MAX_TOOL_ITERATIONS (25) and
 *     by the dispatch deadline below.
 *   • Tools: calculator (local recursive-descent parser, never eval),
 *     wikipedia (REST summary + OpenSearch fallback), weather
 *     (Open-Meteo geocoding + forecast), web_search (keyless Bing
 *     first, DuckDuckGo fallback — real results, never faked), create_automation (governed
 *     POST /automations), add_provider (validate-then-add, keyless or
 *     keyed via keyEnv), reassign_agent (LLM-field-only reassignment,
 *     recorded). Same core tools as the UI, plus the provider/automation
 *     tools the runner's Orchestrator and Provider Researcher need.
 *   • Two model behaviours the first live tests exposed, both handled:
 *     (a) GPT-OSS emits NATIVE tool_calls (finish_reason
 *     "tool_calls", empty content) whenever it feels like it, even
 *     with no `tools` array sent — so the request sends proper
 *     OpenAI function definitions (OPENAI_TOOLS), which pins native
 *     calls to the exact names, and the loop dispatches the first
 *     call directly (extractReplyText still converts a native call
 *     into the JSON action text for the legacy text path).
 *     (b) In its text replies the model shortens tool names ("wiki"
 *     for "wikipedia") despite the contract — so executeTool accepts
 *     the predictable aliases (TOOL_ALIASES) instead of failing the
 *     turn. The UI (src/api/pollinations.ts) has neither of these
 *     two guards yet: its content-only reader reports "empty reply"
 *     on a native tool call, and its registry has no aliases — the UI
 *     loop still runs the JSON text contract (see src/lib/toolLoop.ts).
 *   • Spacing is measured from the last ACTUAL upstream request,
 *     retries included: the anonymous tier counts every request
 *     against its per-IP window, so a retry at the end of call 1
 *     must push call 2's 50s gap out, or call 2 eats a 402.
 *
 * The runner sends only { id, name, model, systemPrompt } for the agent —
 * no enabledTools list — so this endpoint enables the full built-in
 * toolset for every dispatch. That is deliberate: the runner agent is a
 * single-purpose worker, and the tools are read-only / local (nothing
 * here writes, deletes, or spends).
 *
 * ---------------------------------------------------------------------------
 * The anonymous-tier limit — read this before expecting multi-tool turns.
 * ---------------------------------------------------------------------------
 *
 * Upstream LLM: Pollinations.ai. Two tiers:
 *
 *   • No API key (default): https://text.pollinations.ai/openai, model
 *     openai-fast (GPT-OSS 20B). Anonymous tier allows ~1 reply per 45s
 *     per IP, so this service serialises upstream calls and enforces a
 *     50s gap between them (MIN_GAP_MS). The runner aborts a dispatch
 *     after 330s, so the loop has a hard deadline of 320s from the
 *     request's arrival (DISPATCH_DEADLINE_MS) and every upstream call
 *     is capped by the time left to that deadline.
 *
 *     Consequence, stated honestly: on the anonymous tier a dispatch
 *     fits AT MOST ONE tool iteration plus a final answer — propose
 *     (call 1) → run the tool → wait out the 50s gap → propose again
 *     (call 2, ~7s left) → final. If call 2 cannot fit or fails, the
 *     loop does NOT error and does NOT claim it cannot use tools: it
 *     returns the tool's own result as the reply (the UI loop's
 *     "[reached the tool limit]" fallback). The tool result always
 *     reaches the runner. A second, third, or fifth tool call in one
 *     dispatch is impossible on this tier — the gap alone forbids it.
 *
 *   • With a key: set POLLINATIONS_API_KEY (get one at
 *     https://enter.pollinations.ai/keys). The service switches to the
 *     keyed endpoint https://gen.pollinations.ai/v1/chat/completions
 *     with `Authorization: Bearer <key>`, model `openai` (or
 *     POLLINATIONS_MODEL), and drops the 50s gap entirely — keyed
 *     requests are billed to the key's Pollen balance, not subject to
 *     the anonymous per-IP window. The full loop (up to 25 tool
 *     iterations + final) then fits comfortably inside the 320s
 *     deadline. No key is stored in this file or in the repo; it
 *     arrives only as an environment variable on the service unit.
 *
 * If Pollinations is still rate-limited after retries, the service
 * answers 502/429 honestly — the runner records the stage as failed
 * and retries it on the next due tick, instead of recording a canned
 * or tiny-model reply as a success. There is deliberately NO fallback
 * to the local Ollama models (qwen2.5-coder:0.5b / gemma3:1b): a
 * failed stage retries; a bad reply would be filed as done.
 *
 * Runs on jnet1 as systemd unit teamz-agent.service (port 8897).
 * It binds 0.0.0.0: jnet1 has no public IP (tailnet-only), and the
 * Teamz UI on Jesse's phone must reach GET /runner-state on the
 * tailnet address. The runner itself still calls 127.0.0.1:8897/chat
 * from the same host. Logs to stdout (journal) and
 * /var/log/teamz-agent/agent.log. Each tool step is logged, so a
 * tool-using exchange is visible in the log.
 *
 *   GET  /health        -> { ok: true, mode, model, tools, ... }
 *   GET  /usage         -> today's token totals (prompt/completion/
 *                           total, calls) overall and by provider and
 *                           by agent, from /var/lib/teamz-agent/
 *                           usage-daily.json. Read-only, CORS enabled.
 *   GET  /runner-state  -> read-only summary of the headless runner's
 *                           jobs, schedules, stages and runs, from
 *                           /var/lib/teamz-runner/state.json. CORS
 *                           enabled so the UI (port 8895) can fetch it
 *                           cross-port. Never accepts writes.
 *   POST /chat          -> { reply: "..." }
 *   POST /automations   -> localhost-only: validate a proposed automation
 *                           and append it to the runner state (see
 *                           docs/ORCHESTRATOR.md). Refuses anything that
 *                           spends, publishes, releases, or deletes.
 *
 * Providers — the endpoint no longer hardcodes Pollinations for every
 * agent. A provider registry (/var/lib/teamz-agent/providers.json) holds
 * the validated providers; each agent's request carries its
 * provider assignment (agent.provider, from the runner state) and the
 * endpoint routes that agent's calls to its assigned provider. Providers
 * are validated with a live test call before adding — see
 * docs/PROVIDER_RESEARCHER.md. A provider is either keyless
 * ("keyless": true) or keyed: it names "keyEnv", the env var holding its
 * API key (e.g. "GEMINI_API_KEY"), and the key itself lives only in the
 * service env (/etc/teamz-agent.env), never in the registry or this
 * file. Pollinations anonymous (openai-fast) is the default and the
 * only provider validated live as of Nov 26, 2026: Hack Club AI 404s,
 * DuckDuckGo AI is bot-challenged (418), and DeepInfra / Together /
 * OpenRouter / Hugging Face all require an API key, so none of them is
 * in the registry until its key is configured.
 *
 * Rate limits — when an upstream call is refused (402/429), the endpoint
 * appends an event (with the failed request retained) to
 * /var/lib/teamz-agent/rate-limit-events.jsonl. The runner's tick picks
 * it up, wakes the Provider Researcher, and resends the original
 * request — the failed request is never silently dropped.
 */

import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { createServer } from 'node:http';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const PORT = Number(process.env.PORT ?? 8897);
// 0.0.0.0: jnet1 is tailnet-only (no public IP), and the Teamz UI on
// Jesse's phone fetches GET /runner-state on the tailnet address.
// The runner itself still calls 127.0.0.1:8897/chat from the same host.
const HOST = process.env.HOST ?? '0.0.0.0';
const LOG_PATH = process.env.LOG_PATH ?? '/var/log/teamz-agent/agent.log';
// Headless runner state, read-only. The UI's in-tab runner cannot see
// it, so /runner-state exposes it to the UI.
const RUNNER_STATE_PATH =
  process.env.RUNNER_STATE_PATH ?? '/var/lib/teamz-runner/state.json';
// Provider registry, reassignments, and rate-limit events (all local).
const PROVIDER_REGISTRY_PATH =
  process.env.PROVIDER_REGISTRY_PATH ?? '/var/lib/teamz-agent/providers.json';
const REASSIGNMENTS_PATH =
  process.env.REASSIGNMENTS_PATH ?? '/var/lib/teamz-agent/reassignments.json';
const RATE_LIMIT_EVENTS_PATH =
  process.env.RATE_LIMIT_EVENTS_PATH ?? '/var/lib/teamz-agent/rate-limit-events.jsonl';
// Daily token-usage aggregate (see the usage-tracking section): one
// JSON object keyed by UTC date, written atomically, best-effort only.
const USAGE_FILE_PATH =
  process.env.USAGE_FILE_PATH ?? '/var/lib/teamz-agent/usage-daily.json';
// /chat idempotency + progress checkpoint store (lossless-work bylaw,
// Dec 17, 2026): one entry per dispatch idempotency key — in-flight
// progress (tool steps) while running, the stored reply once done.
const CHAT_DEDUPE_PATH =
  process.env.CHAT_DEDUPE_PATH ?? '/var/lib/teamz-agent/chat-dedupe.json';
// The mem20 checkout the runner works on, and the patch staging area.
// repo_read reads files under MEM20_ROOT; stage_patch writes patch JSON
// (never repo files) under PATCH_DIR. The privileged push script
// (root, via sudo) is the only thing that applies a patch to the repo.
const MEM20_ROOT = resolve(process.env.MEM20_ROOT ?? '/opt/mem20');
const PATCH_DIR = process.env.PATCH_DIR ?? '/var/lib/teamz-runner/patches';
// The mem20 toolchest bridge (toolchest.py): the only way Teamz agents
// reach the mem20 tool catalog (527 tools). It spawns the mem20 MCP
// server over stdio on this host. TOOLCHEST_PYTHON is the venv python
// that has the `mcp` package.
const TOOLCHEST_BRIDGE = process.env.TOOLCHEST_BRIDGE ?? '/opt/teamz-agent/toolchest.py';
const TOOLCHEST_PYTHON = process.env.TOOLCHEST_PYTHON ?? '/root/.venv/bin/python';
// The UI is served from port 8895, this service from 8897, so the
// browser treats the UI's fetch as cross-origin. Read-only + no auth
// on a tailnet-only service, so a wildcard origin is acceptable.
const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Accept',
};

/* --- Durable writes (lossless-work bylaw, Dec 17, 2026). ---
 * This file deploys standalone, so it carries its own copy of
 * scripts/durable-write.ts: unique temp file (the old fixed
 * `${path}.tmp` collided with the runner's writer of the same
 * state.json) + fsync + rename + directory fsync. Rename alone is
 * atomic against a process kill but not durable against power loss. */
let durableTmpCounter = 0;
function writeFileDurableSync(path, data) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  durableTmpCounter += 1;
  const tmp = `${path}.tmp-${process.pid}-${durableTmpCounter}-${Math.random().toString(36).slice(2, 10)}`;
  try {
    const fd = openSync(tmp, 'w');
    try {
      writeSync(fd, data, null, 'utf-8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (err) {
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw err;
  }
  try {
    const dfd = openSync(dir, 'r');
    try { fsyncSync(dfd); } finally { closeSync(dfd); }
  } catch (err) {
    if (err?.code !== 'EINVAL' && err?.code !== 'ENOTSUP' && err?.code !== 'EISDIR') throw err;
  }
}
function appendFileDurableSync(path, line) {
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, 'a');
  try {
    writeSync(fd, line, null, 'utf-8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/* --- Upstream: anonymous by default, keyed when a key is present. --- */
const POLLINATIONS_API_KEY = (process.env.POLLINATIONS_API_KEY ?? '').trim();
const KEYED = Boolean(POLLINATIONS_API_KEY);
const POLLINATIONS_URL = KEYED
  ? 'https://gen.pollinations.ai/v1/chat/completions'
  : 'https://text.pollinations.ai/openai';
const MODEL =
  process.env.POLLINATIONS_MODEL?.trim() || (KEYED ? 'openai' : 'openai-fast');
// Anonymous tier: ~1 reply / 45s per IP. Keep a safety margin. Keyed
// requests are billed, not subject to the anonymous per-IP window.
const MIN_GAP_MS = KEYED ? 0 : 50_000;
// The runner aborts a dispatch after 600s (DISPATCH_TIMEOUT_MS in
// runner-lib.ts, raised 330s -> 600s Dec 4 2026); the loop must be done
// and the HTTP response flushed before that. 590s leaves ~10s of margin.
// Jesse, Dec 7 2026: the old 320s deadline (set Nov 26, when the runner
// aborted at 330s) was never raised with it, so every dispatch died at
// 320s with "no time left in dispatch budget" and no job ever finished
// a cycle — last ok stage run Dec 4 19:08 MST.
export const DISPATCH_DEADLINE_MS = 590_000;
// Cap on any single upstream call. The loop tightens this per call to
// whatever time is left to the deadline.
const UPSTREAM_TIMEOUT_MS = 45_000;
/** How many tool iterations a single reply may take before the loop stops. */
const MAX_TOOL_ITERATIONS = 25;

/**
 * Iteration budgets for one dispatch (Jesse, Dec 4, 2026): `enforced` is
 * what the loop actually allows; `stated` is what the system prompt
 * tells the agent it has. They are the same by default — but an agent
 * can carry a larger enforced limit than it is told about, so it has
 * headroom to finish without dying at the limit while still feeling
 * pressure to be economical. The implement agent runs 500 enforced /
 * 100 stated: it kept hitting the 25-call limit exploring before it
 * ever staged a patch.
 */
export function resolveIterationBudgets(agent, prompt = '') {
  let enforced = agent?.maxIterations ?? MAX_TOOL_ITERATIONS;
  let stated = Math.min(agent?.statedMaxIterations ?? enforced, enforced);
  // Opportunity hunts (Dec 17, 2026): at the 25-call budget nemotron
  // ls-explores directory by directory and never files (1 find ever;
  // every completed hunt hit the tool limit). A hunt is a 10-call job:
  // dedupe grep, one candidate grep, verify one file, file, report.
  // State the small budget in the prompt and enforce 14 so a hunt
  // cannot monopolise the shared NVIDIA queue for 25 calls.
  if (/^Opportunity hunt\b/.test(String(prompt ?? '').trim())) {
    enforced = Math.min(enforced, 14);
    stated = Math.min(stated, 10);
  }
  return { enforced, stated };
}

/* ===========================================================================
 * Provider registry — validated providers, keyless or keyed, added only
 * after a live test call.
 *
 * Shape of providers.json:
 *   { providers: [{ id, name, baseUrl, model, keyless: true,
 *                    validatedAt, lastValidated, notes }],
 *     validationLog: [{ ts, candidate, ok, reason }] }
 * A keyed provider carries "keyEnv" instead of keyless: true, e.g.
 *   { id: "gemini", name: "Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
 *     model: "gemini-3-flash", keyEnv: "GEMINI_API_KEY", ... }
 * The key itself is never in the registry: keyEnv only names the env var
 * that holds it (set on the service unit via /etc/teamz-agent.env). A
 * keyed provider whose env var is unset is refused at provision time
 * and never assigned to an agent.
 * Anything gets in only through `provisionProvider` below, which makes
 * a real test call first and refuses anything that asks for a card or
 * payment, or a key it does not have. A provider that fails validation
 * is recorded in validationLog and NOT added — the log is the honest
 * record of what was tried.
 * ========================================================================= */

const POLLINATIONS_PROVIDER = {
  id: 'pollinations',
  name: 'Pollinations (anonymous tier)',
  baseUrl: 'https://text.pollinations.ai/openai',
  model: 'openai-fast',
  keyless: true,
  validatedAt: '2026-11-26T08:14:00Z',
  lastValidated: '2026-11-26T08:14:00Z',
  notes: 'Validated live Nov 26, 2026: test prompt returned exactly "PING". Anonymous tier: ~1 reply/45s per IP, 50s spacing enforced.',
};

function defaultRegistry() {
  return { providers: [POLLINATIONS_PROVIDER], validationLog: [] };
}

function loadRegistry() {
  try {
    if (!existsSync(PROVIDER_REGISTRY_PATH)) return defaultRegistry();
    const parsed = JSON.parse(readFileSync(PROVIDER_REGISTRY_PATH, 'utf-8'));
    if (!parsed || !Array.isArray(parsed.providers)) return defaultRegistry();
    return { providers: parsed.providers, validationLog: Array.isArray(parsed.validationLog) ? parsed.validationLog : [] };
  } catch {
    return defaultRegistry();
  }
}

function saveRegistry(registry) {
  writeFileDurableSync(PROVIDER_REGISTRY_PATH, JSON.stringify(registry, null, 2) + '\n');
}

function recordValidation(registry, candidate, ok, reason) {
  registry.validationLog = [
    ...(registry.validationLog ?? []),
    { ts: new Date().toISOString(), candidate, ok, reason: String(reason).slice(0, 500) },
  ].slice(-100);
}

/**
 * Validate a candidate provider with a real test call: POST a PING prompt
 * to its OpenAI-compatible chat endpoint and require a real, non-empty
 * reply. Returns { ok, reason }. Never adds anything itself. A keyed
 * candidate (keyEnv set) sends its key as a Bearer token — the key comes
 * from the named env var only, never from the candidate, and is never
 * logged. A keyed candidate whose env var is unset fails validation.
 */
async function validateProviderCandidate(candidate) {
  const { id, name, baseUrl, model } = candidate;
  if (!id || !baseUrl || !model) return { ok: false, reason: 'candidate needs id, baseUrl, and model' };
  if (!/^https:\/\//.test(baseUrl)) return { ok: false, reason: 'baseUrl must be https' };
  const headers = { 'Content-Type': 'application/json' };
  if (candidate.keyEnv) {
    const key = (process.env[candidate.keyEnv] ?? '').trim();
    if (!key) return { ok: false, reason: `provider needs API key in env var "${candidate.keyEnv}" — not set` };
    headers.Authorization = `Bearer ${key}`;
  }
  try {
    const res = await fetch(baseUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with exactly the word PING.' }], stream: false }),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) {
      const keyHint = /api key|authorization|unauthorized|401|403/i.test(text) ? ' (looks like it needs an API key — not keyless)' : '';
      return { ok: false, reason: `test call returned ${res.status}${keyHint}: ${text.slice(0, 200)}` };
    }
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      return { ok: false, reason: 'test call returned non-JSON on success' };
    }
    const reply = extractReplyText(payload);
    if (!reply.trim()) return { ok: false, reason: 'test call returned an empty reply' };
    return { ok: true, reason: `test call returned a real reply: ${JSON.stringify(reply.slice(0, 80))}` };
  } catch (err) {
    return { ok: false, reason: `test call failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Provision a provider: validate first, add only on success. Returns the
 * outcome; a failure is recorded in validationLog and the registry is
 * left unchanged. Keyed providers are allowed when they name their key's
 * env var (keyEnv) and that env var is set — the key itself is never
 * stored in the registry. A provider that needs a key but names no
 * keyEnv, or whose keyEnv is unset, is refused.
 */
async function provisionProvider(candidate) {
  const registry = loadRegistry();
  if (registry.providers.some((p) => p.id === candidate.id)) {
    return { ok: false, reason: `provider "${candidate.id}" is already in the registry` };
  }
  const keyEnv = typeof candidate.keyEnv === 'string' ? candidate.keyEnv.trim() : '';
  const keyed = keyEnv.length > 0;
  if (keyed) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyEnv)) {
      recordValidation(registry, candidate.id, false, `refused: keyEnv "${keyEnv}" is not a valid env var name`);
      saveRegistry(registry);
      return { ok: false, reason: `refused: keyEnv "${keyEnv}" is not a valid env var name` };
    }
    if (!(process.env[keyEnv] ?? '').trim()) {
      recordValidation(registry, candidate.id, false, `refused: keyed provider needs env var "${keyEnv}" — not set`);
      saveRegistry(registry);
      return { ok: false, reason: `refused: keyed provider "${candidate.id}" needs API key in env var "${keyEnv}" — not set` };
    }
  } else if (candidate.keyless !== true) {
    recordValidation(registry, candidate.id, false, 'refused: keyless must be true, or name keyEnv for a keyed provider');
    saveRegistry(registry);
    return { ok: false, reason: 'refused: only keyless providers, or keyed providers with keyEnv, may be added' };
  }
  const check = await validateProviderCandidate(candidate);
  recordValidation(registry, candidate.id, check.ok, check.reason);
  if (!check.ok) {
    saveRegistry(registry);
    return { ok: false, reason: `validation failed: ${check.reason}` };
  }
  const now = new Date().toISOString();
  registry.providers.push({
    id: candidate.id,
    name: candidate.name ?? candidate.id,
    baseUrl: candidate.baseUrl,
    model: candidate.model,
    keyless: !keyed,
    ...(keyed ? { keyEnv } : {}),
    validatedAt: now,
    lastValidated: now,
    notes: candidate.notes ?? '',
  });
  saveRegistry(registry);
  log(`provider provisioned: ${candidate.id} (${candidate.model}) — ${check.reason}`);
  return { ok: true, reason: `provider "${candidate.id}" validated and added — ${check.reason}` };
}

/* --- Runner state, written only through the controlled paths below. --- */

function loadRunnerStateJson() {
  return JSON.parse(readFileSync(RUNNER_STATE_PATH, 'utf-8'));
}

function saveRunnerStateJson(state) {
  writeFileDurableSync(RUNNER_STATE_PATH, JSON.stringify(state, null, 2) + '\n');
}

function loadReassignments() {
  try {
    if (!existsSync(REASSIGNMENTS_PATH)) return [];
    const parsed = JSON.parse(readFileSync(REASSIGNMENTS_PATH, 'utf-8'));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveReassignments(list) {
  writeFileDurableSync(REASSIGNMENTS_PATH, JSON.stringify(list, null, 2) + '\n');
}

/**
 * Reassign one agent's LLM assignment (provider + model) in the runner
 * state, LLM fields ONLY. Refuses unknown agents, unknown providers, and
 * any attempt to touch anything else. A provider is assignable when it is
 * keyless, or when it is keyed and its key is configured — a keyed
 * provider with no key configured is never assigned, so an agent is
 * never pointed at a provider that cannot answer. Every change is
 * recorded with from/to/when/why.
 */
function reassignAgentLlm(agentId, providerId, model, reason) {
  const registry = loadRegistry();
  const provider = registry.providers.find((p) => p.id === providerId);
  if (!provider) return { ok: false, reason: `unknown provider "${providerId}" — not in the registry` };
  if (provider.keyless !== true && !provider.keyEnv) {
    return { ok: false, reason: `provider "${providerId}" is neither keyless nor keyed (no keyEnv)` };
  }
  if (provider.keyEnv && !(process.env[provider.keyEnv] ?? '').trim()) {
    return { ok: false, reason: `provider "${providerId}" needs API key in env var "${provider.keyEnv}" — not set` };
  }
  if (model && model !== provider.model) {
    return { ok: false, reason: `model "${model}" does not match provider "${providerId}" (model "${provider.model}")` };
  }
  let state;
  try {
    state = loadRunnerStateJson();
  } catch (err) {
    return { ok: false, reason: `cannot read runner state: ${err instanceof Error ? err.message : String(err)}` };
  }
  const agent = (state.agents ?? []).find((a) => a.id === agentId);
  if (!agent) return { ok: false, reason: `unknown agent "${agentId}"` };
  const from = { provider: agent.provider ?? 'pollinations', model: agent.model ?? '' };
  // Refuse only a true no-op: the agent already EXPLICITLY carries this
  // provider + model. Pinning an agent that has no provider field yet is
  // a real change (the record gains the assignment), not a no-op.
  if (agent.provider === providerId && agent.model === provider.model) {
    return { ok: false, reason: `${agent.name} is already on ${providerId}/${provider.model} — nothing to change` };
  }
  agent.provider = providerId;
  agent.model = provider.model;
  const entry = {
    agentId,
    agentName: agent.name,
    from,
    to: { provider: providerId, model: provider.model },
    reason: String(reason ?? '').slice(0, 500),
    ts: new Date().toISOString(),
  };
  saveReassignments([...loadReassignments(), entry]);
  saveRunnerStateJson(state);
  log(`reassigned ${agentId}: ${from.provider}/${from.model} -> ${providerId}/${provider.model} (${entry.reason})`);
  return { ok: true, reason: `reassigned ${agent.name} from ${from.provider}/${from.model} to ${providerId}/${provider.model}`, entry };
}

const rateLimitEventSeen = new Map();
export function shouldRecordRateLimitEvent(event, now = Date.now()) {
  // Dec 17, 2026 rescue storm: every failed hunt recorded a fresh
  // event, the runner resent it, that failed and recorded another —
  // 77 dispatches in one hour against a 6/min provider. One event per
  // agent+prompt per 30 min is enough for rescue+backoff to work.
  const key = `${event.agentId ?? ''}\0${String(event.prompt ?? '').slice(0, 200)}`;
  const last = rateLimitEventSeen.get(key) ?? 0;
  if (now - last < 30 * 60 * 1000) return false;
  rateLimitEventSeen.set(key, now);
  return true;
}

/** Append a rate-limit event (failed request retained) for the runner tick.
 * Returns true when the event was actually written — the caller must not
 * claim it was recorded when the append failed (EACCES on a root-owned
 * events file hid a real 402 event on Nov 26, 2026). */
function recordRateLimitEvent(event) {
  if (!shouldRecordRateLimitEvent(event)) {
    log(
      `rate-limit event deduped for agent=${event.agentName ?? '?'} provider=${event.provider} (same prompt within 30m)`,
    );
    return false;
  }
  try {
    appendFileDurableSync(RATE_LIMIT_EVENTS_PATH, JSON.stringify(event) + '\n');
    return true;
  } catch (err) {
    log(`rate-limit event NOT recorded: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/* ===========================================================================
 * Repo tools — the governed push path's read/stage half (docs/PUSH_PATH.md).
 *
 * The agents work on the mem20 checkout at MEM20_ROOT, but they never
 * write to it directly: repo_read reads files, stage_patch stages ONE
 * small patch as JSON under PATCH_DIR. The privileged push script
 * (root, via sudo) is the only thing that applies a patch to the repo,
 * and only after the Reviewer approved the push stage.
 *
 * Both tools treat their inputs as untrusted: paths must stay inside
 * the repo, blocked paths are refused, and stage_patch verifies the job
 * is really sitting on its implement stage (the patch-producing stage)
 * before it stages anything.
 * ========================================================================= */

// Paths a staged patch may never touch: workflow files (the token has no
// `workflow` scope and Jesse applies those himself), the starlette cap in
// requirements.txt, and anything secret.
const PATCH_BLOCKED_PREFIXES = ['.github/', '.git/'];
const PATCH_BLOCKED_NAMES = new Set(['requirements.txt']);
const PATCH_BLOCKED_SEGMENTS = new Set(['secrets', '.git']);
const PATCH_BLOCKED_SUFFIXES = ['.env'];
// Reads are harmless, so repo_read blocks only secrets and git internals.
const READ_BLOCKED_SEGMENTS = new Set(['secrets', '.git']);
const READ_BLOCKED_SUFFIXES = ['.env'];

const JOB_ID_RE = /^job-[a-z0-9][a-z0-9-]*$/;
const MAX_READ_CHARS = 1000;
const MAX_OLD_TEXT_CHARS = 2000;
const MAX_NEW_TEXT_CHARS = 5000;
const MAX_MESSAGE_CHARS = 200;

/** Resolve `rel` under MEM20_ROOT, or null when it escapes / is malformed. */
function resolveRepoPath(rel) {
  if (typeof rel !== 'string' || !rel || rel.includes('\0') || rel.includes('\\')) return null;
  if (rel.startsWith('/')) return null;
  const parts = rel.split('/');
  if (parts.some((p) => p === '..' || p === '')) return null;
  const abs = resolve(MEM20_ROOT, rel);
  if (abs !== MEM20_ROOT && !abs.startsWith(`${MEM20_ROOT}/`)) return null;
  return { rel: parts.join('/'), abs };
}

function pathBlocked(rel, { segments, prefixes, names, suffixes }) {
  const parts = rel.split('/');
  if (parts.some((p) => segments.has(p))) return true;
  if (prefixes.some((pre) => rel.startsWith(pre))) return true;
  if (names.has(parts[parts.length - 1])) return true;
  if (suffixes.some((suf) => rel.endsWith(suf))) return true;
  return false;
}

function countOccurrences(text, needle) {
  if (!needle) return 0;
  return text.split(needle).length - 1;
}

/* ===========================================================================
 * Per-job read scoping (Jesse, Dec 4, 2026 — the tool-call leak).
 *
 * The leak: implement agents burn their ~6 iterations (the 320s dispatch
 * deadline binds first) exploring the whole repo via repo_read and shell
 * reads instead of implementing and staging a patch, so the stage fails
 * with "no patch staged". Jesse's order: scope exactly which files they
 * are allowed to read.
 *
 * How it works:
 *  - The /chat handler derives ONE scope per dispatch and threads it
 *    through toolCtx (readScope). repo_read and shell enforce it at
 *    runtime; the scope is also written into the system prompt so the
 *    agent knows up front (prompt-level as well as runtime).
 *  - The scope is derived per job from the job's own brief text — the
 *    implement brief quotes the design/build outputs, which name the
 *    files to change. It is never a hardcoded global list: a job that
 *    names no files gets no scope.
 *  - A scope is a set of top-level directories (the first path segment
 *    of each file the brief names) plus the exact named files. A read
 *    is allowed when the path is a named file or sits under a named
 *    top-level directory. Directory scoping (not exact-file) is
 *    deliberate: implementing a file needs its siblings — the test next
 *    to it, the module __init__, the tools it wires — and the goal is
 *    to stop whole-repo exploration, not to achieve least-privilege
 *    perfection. The scope is still proportional to the job: a job
 *    naming one subsystem may read one subsystem, not 140.
 *  - Enforced on the IMPLEMENT stage only (the stage where the leak
 *    kills jobs). Design needs to explore to find what to change, and
 *    build needs the design's files plus test scaffolding; scoping
 *    those stages would block legitimate work. The stage comes from
 *    the job record in runner state (the same source stage_patch
 *    uses), so a dispatch for any other stage — or a dispatch whose
 *    job cannot be found — is unscoped.
 *  - Graceful degradation at every step: no job id in the brief, job
 *    not in runner state, state unreadable, not the implement stage,
 *    or a brief that names no files — all yield NO scope, and reads
 *    proceed exactly as before. A scope never blocks a job that has
 *    no derivable file list.
 *  - Lines: NOT scoped. The brief names files, not reliable line
 *    numbers — the design output does not carry line ranges for the
 *    files to change, and parsing line numbers out of prose would be
 *    a guess, not a scope. File/directory scoping is what is built;
 *    line ranges would need the design stage to emit them as data,
 *    which is a design-stage change, not an endpoint one.
 *  - Shell scoping is best-effort, not a sandbox: it catches explicit
 *    path references in the command (absolute repo paths, and
 *    relative paths that resolve to a repo file). It does not model
 *    `cd`, variables, or command substitution, so a command that
 *    changes directory and then reads relatively can slip through.
 *    The primary enforcement is repo_read, the tool the agent uses
 *    for reads; shell is a second net, not a guarantee.
 * ========================================================================= */

// Repo-style file paths a brief names (mirrors runner-lib's
// briefFileMentions pattern, kept in sync). A match must carry a known
// extension so version strings and bare words do not count as files.
const READ_SCOPE_FILE_RE = /[\w./-]+\.(?:ts|tsx|js|mjs|py|md|json|html|css|yml|yaml|toml|txt|sh)\b/g;
// Repo-style directory paths a brief names (a path ending in '/').
const READ_SCOPE_DIR_RE = /(?:^|[\s"'(`])([\w.-]+\/[\w./-]*\/)/g;
// A job id as it appears in a brief ("job-dreamwork-..." / "job-...").
const READ_SCOPE_JOB_RE = /\bjob-[a-z0-9][a-z0-9-]*/;

/** The file and directory paths a text names, deduplicated. */
export function extractReadScopeMentions(text) {
  const src = typeof text === 'string' ? text : '';
  const files = new Set();
  const dirs = new Set();
  for (const m of src.matchAll(READ_SCOPE_FILE_RE)) {
    const p = m[0].replace(/^\.\//, '');
    if (!p || p.startsWith('/') || p.includes('://')) continue;
    // A first segment with a dot is a URL host (github.com/...), not a
    // repo path — repo top-level dirs never contain a dot.
    if (p.split('/')[0].includes('.')) continue;
    files.add(p);
  }
  for (const m of src.matchAll(READ_SCOPE_DIR_RE)) {
    const p = m[1].replace(/^\.\//, '').replace(/\/+$/, '');
    if (!p || p.startsWith('/') || p.includes('://')) continue;
    if (p.split('/')[0].includes('.')) continue;
    dirs.add(p);
  }
  return { files: [...files].sort(), dirs: [...dirs].sort() };
}

/** True when `top` is a real top-level directory of the repo. */
function isRealTopDir(top) {
  if (!top || top.includes('.') || top.includes('/')) return false;
  try {
    return statSync(resolve(MEM20_ROOT, top)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The read scope for a brief: the top-level directories of the files
 * the brief names, plus the exact named files. Returns null when the
 * brief names no usable directory — a root-file-only brief, or one
 * naming nothing at all, yields no scope (graceful degradation: the
 * job reads as before instead of being blocked on a scope that cannot
 * describe what it needs).
 *
 * Only mentions that name something real in the repo count. The brief
 * is prose: it also mentions GitHub paths (bythewayz66-glitch/mem20),
 * version numbers (12/), TODOs, and other path-shaped tokens that
 * are not repo directories. Without this filter those junk tokens
 * become the scope and the agent is refused its own legitimate
 * reads — seen live Dec 4, 2026: a job scoped to just "12" had its
 * grep refused. A mention that names a file that does not exist yet
 * (a brand-new subsystem, or a new file in an existing directory)
 * still scopes its directory when that directory is real — the
 * agent cannot read a file that does not exist, and the files it
 * wires into do exist.
 */
export function deriveReadScope(text) {
  const { files, dirs } = extractReadScopeMentions(text);
  const scopeDirs = new Set();
  const scopeFiles = [];
  for (const f of files) {
    const top = f.split('/')[0];
    if (top && isRealTopDir(top)) {
      scopeDirs.add(top);
      if (existsSync(resolve(MEM20_ROOT, f))) scopeFiles.push(f);
    }
  }
  for (const d of dirs) {
    const top = d.split('/')[0];
    if (top && isRealTopDir(top)) scopeDirs.add(top);
  }
  if (scopeDirs.size === 0) return null;
  return { files: scopeFiles, dirs: [...scopeDirs].sort() };
}

/** True when repo-relative `rel` is inside `scope` (a scope of null means unscoped — allowed). */
export function isPathInReadScope(rel, scope) {
  if (!scope) return true;
  if (scope.files.includes(rel)) return true;
  const top = rel.split('/')[0];
  return scope.dirs.includes(top);
}

/** The refusal an out-of-scope read gets — it names what the job MAY read, so the agent redirects instead of burning iterations. */
export function readScopeRefusal(rel, scope) {
  const allowed = [...scope.dirs.map((d) => `${d}/`), ...scope.files.filter((f) => !f.includes('/'))].join(', ');
  return (
    `read refused: ${rel} is outside this job's read scope. ` +
    `This implement job may read only the subsystems its design names: ${allowed}. ` +
    `Read those files instead — do not explore the rest of the repo. ` +
    `If a file outside this scope is genuinely needed to implement, say so plainly in your reply instead of reading it.`
  );
}

/** The system-prompt block that tells the agent its read scope up front (prompt-level as well as runtime). */
export function readScopePromptBlock(scope) {
  if (!scope) return '';
  const allowed = [...scope.dirs.map((d) => `${d}/`), ...scope.files.filter((f) => !f.includes('/'))].join(', ');
  return (
    `## Files you may read\n` +
    `This implement job is scoped to the files its design names. You may read only: ${allowed}. ` +
    `Do not read other parts of the repo — a read outside this scope is refused, and the refusal names what you may read instead. ` +
    `Read the files you need, stage your patch, and answer. If a file outside this scope is genuinely needed to implement, say so plainly in your reply instead of reading it.`
  );
}

/**
 * The read scope for one dispatch, stage-gated: only an implement-stage
 * job gets a scope, and only from its own brief text. Every failure
 * mode (no job id, unknown job, not implement, brief names no files)
 * yields null — unscoped, reads as before. `state` is the parsed runner
 * state (or null when it could not be read).
 */
export function readScopeForJob(text, jobId, state) {
  if (typeof jobId !== 'string' || !JOB_ID_RE.test(jobId)) return null;
  const job = Array.isArray(state?.jobs) ? state.jobs.find((j) => j.id === jobId) : null;
  if (!job) return null;
  const stage = job.stages?.[job.currentStageIndex]?.stage;
  if (stage !== 'implement') return null;
  return deriveReadScope(text);
}

/** The job id a dispatch brief names (first match), or null. */
export function jobIdFromDispatchText(text) {
  const m = typeof text === 'string' ? text.match(READ_SCOPE_JOB_RE) : null;
  return m ? m[0] : null;
}

/**
 * The shell counterpart of the read scope: refuse a command that
 * references a repo path outside the scope. Best-effort — explicit
 * paths only (see the header comment). Returns the refusal message,
 * or null when the command is allowed. `cwd` is the command's working
 * directory (SHELL_HOME when the caller passes none).
 */
export function shellScopeRefusal(command, cwd, scope) {
  if (!scope) return null;
  const refusal = (tok) => readScopeRefusal(tok, scope).replace(/^read refused:/, 'shell refused:');
  // A working directory inside the repo is itself a directory read:
  // refuse when it sits outside the scope (the repo root itself is
  // fine — the command's own path tokens are checked below).
  const cwdRel = repoRelPath(cwd);
  if (cwdRel && cwdRel !== '' && !isPathInReadScope(cwdRel, scope)) {
    return refusal(cwd);
  }
  const tokens = String(command ?? '').split(/[\s|;&<>()$`'"]+/).filter(Boolean);
  for (const tok of tokens) {
    if (tok.startsWith('-')) continue; // flag
    if (tok.includes('://')) continue; // URL
    if (tok === '.git' || tok.startsWith('.git/')) continue; // .git is version-control metadata, not repo content — a grep exclusion like `grep -v .git/` is not a read
    if (tok === '.' || tok === './' || tok.startsWith('./')) {
      // A bare '.' is the working directory itself: from the repo root
      // that is the whole repo, which no scope covers.
      if (cwdRel === '') return refusal(tok);
      if (cwdRel && !isPathInReadScope(cwdRel, scope)) return refusal(tok);
      continue;
    }
    let rel = null;
    if (tok.startsWith(`${MEM20_ROOT}/`)) {
      rel = tok.slice(MEM20_ROOT.length + 1);
    } else if (tok.startsWith('/')) {
      continue; // absolute path outside the repo — not a repo read
    } else if (tok.includes('/')) {
      // Relative path: it is a repo read only when it resolves to a
      // repo file — under the repo root, or under a repo cwd.
      if (existsSync(resolve(MEM20_ROOT, tok))) rel = tok;
      else if (cwdRel && existsSync(resolve(cwd, tok))) rel = `${cwdRel}/${tok}`;
      else continue;
    } else if (/\.(?:ts|tsx|js|mjs|py|md|json|html|css|yml|yaml|toml|txt|sh)$/.test(tok)) {
      // Bare filename: a repo-root file, or a file under a repo cwd.
      if (existsSync(resolve(MEM20_ROOT, tok))) rel = tok;
      else if (cwdRel && existsSync(resolve(cwd, tok))) rel = `${cwdRel}/${tok}`;
      else continue;
    } else {
      continue; // command name, bare word — not a path
    }
    rel = (rel ?? '').replace(/\/+$/, '');
    if (rel && !isPathInReadScope(rel, scope)) return refusal(tok);
  }
  return null;
}

/** Repo-relative path for an absolute path under MEM20_ROOT ('' for the root itself, null when outside the repo). */
function repoRelPath(abs) {
  if (typeof abs !== 'string' || !abs) return null;
  const norm = resolve(abs);
  if (norm === MEM20_ROOT) return '';
  if (norm.startsWith(`${MEM20_ROOT}/`)) return norm.slice(MEM20_ROOT.length + 1);
  return null;
}

/**
 * Read a file (or the excerpt around a search string) under MEM20_ROOT.
 * Args JSON: {"file", "find"?}. Returns at most ~1000 chars — the tool
 * loop truncates observations at 1200, so a longer return would be cut
 * mid-sentence. `find` is how the agent reaches a sentence deep in a
 * file: the excerpt is centred on the first match.
 */
export function runRepoRead(args, ctx) {
  let input;
  try {
    input = JSON.parse(args);
  } catch {
    throw new Error('repo_read needs a JSON object like {"file": "docs/README.md", "find": "some sentence"}');
  }
  const resolved = resolveRepoPath(input.file);
  if (!resolved) {
    throw new Error(`repo_read refused: bad path ${JSON.stringify(input.file)} — relative paths inside the repo only`);
  }
  if (
    pathBlocked(resolved.rel, {
      segments: READ_BLOCKED_SEGMENTS,
      prefixes: [],
      names: new Set(),
      suffixes: READ_BLOCKED_SUFFIXES,
    })
  ) {
    throw new Error(`repo_read refused: ${resolved.rel} is not readable through this tool`);
  }
  // Per-job read scoping (Jesse, Dec 4, 2026 — the tool-call leak):
  // an implement dispatch may read only the subsystems its design
  // names. The refusal names what the job MAY read, so the agent
  // redirects instead of burning iterations exploring. No scope in
  // the context means unscoped — reads proceed as before.
  const scope = ctx?.readScope ?? null;
  if (scope && !isPathInReadScope(resolved.rel, scope)) {
    throw new Error(readScopeRefusal(resolved.rel, scope));
  }
  let text;
  try {
    text = readFileSync(resolved.abs, 'utf-8');
  } catch {
    throw new Error(`repo_read: cannot read ${resolved.rel} — no such file in the repo`);
  }
  const find = typeof input.find === 'string' && input.find ? input.find : null;
  if (!find) {
    const head = text.slice(0, MAX_READ_CHARS);
    return `${resolved.rel} (${text.length} chars total):\n${head}${text.length > MAX_READ_CHARS ? '\n…[truncated]' : ''}`;
  }
  const idx = text.indexOf(find);
  if (idx === -1) return `no match for ${JSON.stringify(find)} in ${resolved.rel} (${text.length} chars total)`;
  const start = Math.max(0, idx - 400);
  const end = Math.min(text.length, idx + find.length + 400);
  let excerpt = text.slice(start, end);
  if (excerpt.length > MAX_READ_CHARS) excerpt = excerpt.slice(0, MAX_READ_CHARS);
  return `${resolved.rel} — match for ${JSON.stringify(find)} at char ${idx} of ${text.length}:\n${start > 0 ? '…' : ''}${excerpt}${end < text.length ? '…' : ''}`;
}

/**
 * Read the Build Room (conv-build-room) from the runner state: the items
 * needing assignment, the recent deliveries, and the agents available.
 * This is the Orchestrator's triage tool — it had no way to see the room
 * (its replies said so for 35 straight runs), so it could never @mention
 * a real agent. The output is kept compact (under ~1050 chars) because
 * tool observations are truncated at 1200 chars in the loop.
 *
 * Args JSON (all optional): {"what": "unassigned" | "room" | "agents",
 * "role": "<keyword to match agent names>"}.
 * - "unassigned" (default): triage items (denied work to reassign),
 *   gate items (assignments that did not reach the room), and the most
 *   recent room messages — the work that needs assigning.
 * - "room": the most recent Build Room messages.
 * - "agents": agents matching `role` (name/id substring,
 *   case-insensitive), one line each: Name (@agent-id) [provider].
 *   Without a role, a provider breakdown and a hint to pass a role.
 */
export function runRoomRead(args) {
  let input = {};
  if (typeof args === 'string' && args.trim()) {
    try {
      input = JSON.parse(args);
    } catch {
      throw new Error('room_read needs a JSON object like {"what": "unassigned"} or {"what": "agents", "role": "backend"}');
    }
  }
  let state;
  try {
    state = loadRunnerStateJson();
  } catch (err) {
    throw new Error(`room_read: cannot read runner state — ${err instanceof Error ? err.message : String(err)}`);
  }
  const what = typeof input.what === 'string' ? input.what : 'unassigned';
  const role = typeof input.role === 'string' ? input.role.trim().toLowerCase() : '';
  const messages = Array.isArray(state.channelMessages) ? state.channelMessages : [];
  const agents = Array.isArray(state.agents) ? state.agents : [];
  const oneLine = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
  const excerpt = (text, n = 140) => {
    const line = oneLine(text);
    return line.length > n ? `${line.slice(0, n)}…` : line;
  };
  const roomMessages = messages.filter((m) => m.channelId === 'conv-build-room');
  if (what === 'agents') {
    if (!role) {
      const counts = {};
      for (const a of agents) counts[a.provider ?? 'none'] = (counts[a.provider ?? 'none'] ?? 0) + 1;
      const breakdown = Object.entries(counts)
        .sort((x, y) => y[1] - x[1])
        .map(([p, n]) => `${p} ${n}`)
        .join(', ');
      return `${agents.length} agents: ${breakdown}. Pass a role keyword, e.g. {"what":"agents","role":"backend"}, to list matching agents with their @handles.`;
    }
    const matched = agents.filter((a) => `${a.name ?? ''} ${a.id ?? ''}`.toLowerCase().includes(role));
    if (matched.length === 0) {
      return `no agents match role ${JSON.stringify(input.role)} — try another keyword, e.g. "backend", "qa", "writer".`;
    }
    const lines = matched
      .slice(0, 12)
      .map((a) => `${a.name} (@${a.id}) [${a.provider ?? 'default'}]`);
    return `${matched.length} agent(s) matching ${JSON.stringify(input.role)}:\n${lines.join('\n')}${matched.length > 12 ? `\n…${matched.length - 12} more` : ''}`;
  }
  if (what === 'room') {
    const recent = roomMessages.slice(-8);
    if (recent.length === 0) return 'The Build Room is empty — no messages recorded yet.';
    return recent.map((m) => `[${m.kind}] ${m.agentName}: ${excerpt(m.text, 130)}`).join('\n');
  }
  // Default: "unassigned" — the work that needs assigning, most urgent
  // first. Lines are added only while the total stays compact.
  const lines = [];
  let total = 0;
  const add = (line) => {
    if (total + line.length + 1 > 1050) return;
    lines.push(line);
    total += line.length + 1;
  };
  for (const m of roomMessages.filter((m) => m.kind === 'triage').slice(-4)) {
    add(`TRIAGE (needs reassigning): ${excerpt(m.text, 160)}`);
  }
  for (const m of roomMessages.filter((m) => m.kind === 'gate').slice(-3)) {
    add(`GATE (did not reach the room): ${excerpt(m.text, 160)}`);
  }
  for (const m of roomMessages.slice(-5)) {
    add(`[${m.kind}] ${m.agentName}: ${excerpt(m.text, 120)}`);
  }
  if (lines.length === 0) return 'No unassigned work in the Build Room right now — nothing to assign.';
  return lines.join('\n');
}

/**
 * Post a message to the Build Room (conv-build-room) in the runner state.
 * This is the write half of room_read, which did not exist until Dec 4,
 * 2026 (Jesse: "If they dont exist create them and give them to
 * everyone") — the Orchestrator's prompt orders it to assign work "by
 * @mentioning that agent in the Build Room", and the supervisors assign
 * the same way, but no agent had any tool that could write to the room,
 * so assignments "did NOT reach the room" (gate items) and the room only
 * ever showed the runner's own gate noise. The message lands in the same
 * channelMessages record room_read reads, with the same id format, the
 * same 4000-char cap, and the same trim (newest 50 triage/gate, newest
 * 200 others) as the runner's recordChannelMessage, so the room never
 * grows unboundedly. The runner's merge-save is append-only for
 * channelMessages by id, so a message written here survives the next
 * tick's save. Same load-mutate-save pattern as reassign_agent and the
 * /automations route — the whole write is synchronous, so the window is
 * sub-millisecond.
 *
 * Args JSON: {"text": "<message, may @mention an agent by name or
 * @agent-id>", "kind" (optional: one of the room kinds)}.
 * - kind defaults to "mention" when the text @mentions an agent in the
 *   runner state, else the caller's role kind ("orchestrator" for the
 *   Orchestrator, "supervisor" for a supervisor, "cron" for anyone else).
 * - The caller is identified from the tool context the /chat handler
 *   threads through (ctx.agentId / ctx.agentName); without one the
 *   message is recorded as an unknown agent. The @mention fan-out still
 *   runs off the agent's reply text, as before — room_write is the
 *   assignment reaching the room, not a new dispatch path.
 * Returns a confirmation naming the message id and any @mentioned agents.
 */
const ROOM_KINDS = new Set([
  'cron',
  'orchestrator',
  'supervisor',
  'mention',
  'researcher',
  'resend',
  'gate',
  'triage',
]);

export function runRoomWrite(args, ctx) {
  let input = {};
  if (typeof args === 'string' && args.trim()) {
    try {
      input = JSON.parse(args);
    } catch {
      throw new Error('room_write needs a JSON object like {"text": "@agent-qa-tester — ..."}');
    }
  }
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (!text) {
    throw new Error('room_write needs {"text": "<message to post to the Build Room>"} — text was missing or empty');
  }
  let state;
  try {
    state = loadRunnerStateJson();
  } catch (err) {
    throw new Error(`room_write: cannot read runner state — ${err instanceof Error ? err.message : String(err)}`);
  }
  const agents = Array.isArray(state.agents) ? state.agents : [];
  const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // @mentions that resolve to a real agent, by name or @agent-id
  // (case-insensitive; longest name wins is the UI parser's rule, but a
  // post that names two agents genuinely mentions both).
  const mentioned = [];
  for (const a of agents) {
    const name = String(a.name ?? '').trim();
    const id = String(a.id ?? '').trim();
    if (name && new RegExp(`@${escapeRegExp(name)}(?![A-Za-z0-9_-])`, 'i').test(text)) mentioned.push(a);
    else if (id && new RegExp(`@${escapeRegExp(id)}(?![A-Za-z0-9_-])`, 'i').test(text)) mentioned.push(a);
  }
  const callerId = String(ctx?.agentId ?? input.agentId ?? '').trim();
  const callerName = String(ctx?.agentName ?? input.agentName ?? '').trim() || 'Unknown agent';
  let kind = typeof input.kind === 'string' ? input.kind.trim() : '';
  if (kind && !ROOM_KINDS.has(kind)) {
    throw new Error(`room_write: unknown kind ${JSON.stringify(kind)} — use one of ${[...ROOM_KINDS].join(', ')}`);
  }
  if (!kind) {
    if (mentioned.length) kind = 'mention';
    else if (callerId === 'agent-orchestrator') kind = 'orchestrator';
    else if (callerId.startsWith('agent-supervisor-')) kind = 'supervisor';
    else kind = 'cron';
  }
  const full = {
    id: `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    ts: Date.now(),
    channelId: 'conv-build-room',
    agentId: callerId || 'unknown',
    agentName: callerName,
    kind,
    text: text.slice(0, 4000),
  };
  const next = [...(Array.isArray(state.channelMessages) ? state.channelMessages : []), full];
  // Same trim as the runner's recordChannelMessage: newest 50
  // triage/gate, newest 200 others, back in chronological order.
  const indexed = next.map((m, i) => ({ m, i }));
  const pinned = indexed.filter(({ m }) => m.kind === 'triage' || m.kind === 'gate').slice(-50);
  const others = indexed.filter(({ m }) => m.kind !== 'triage' && m.kind !== 'gate').slice(-200);
  state.channelMessages = [...pinned, ...others]
    .sort((a, b) => a.m.ts - b.m.ts || a.i - b.i)
    .map(({ m }) => m);
  saveRunnerStateJson(state);
  return `posted to the Build Room as ${full.id} (kind ${kind}${mentioned.length ? `, @mentioned ${mentioned.map((a) => a.name).join(', ')}` : ''})`;
}

/* --- mem20 toolchest gateway (Jesse, Nov 28, 2026) ---------------------- */
/*
 * The agents only had wikipedia/weather/calculator — three tools each,
 * the same three for everyone — while mem20 has a 527-tool catalog (the
 * toolchest) the agents could not reach: the mem20 MCP was never
 * connected to Teamz. The gateway is two tools backed by
 * /opt/teamz-agent/toolchest.py, a Python bridge that spawns the mem20
 * MCP server over stdio and speaks JSON-RPC via the MCP SDK:
 *   • toolchest_search — search the catalog by keyword and/or domain.
 *   • toolchest_call   — invoke one mem20 tool by name with JSON args.
 * The bridge caches the catalog (1h TTL) so a search is fast after the
 * first call; a call always spawns the server (up to ~40s startup).
 * Destructive actions are refused on both sides of the bridge (the
 * endpoint checks first, the bridge re-checks): delete/remove/destroy/
 * spend/publish/release/sell/charge/refund, plus named external-publish
 * tools (social post, outbound messages, direct git commits/PRs).
 * Tool observations are truncated at 1200 chars in the loop, so search
 * results are kept to one short line per tool (10 max).
 */

const TOOLCHEST_DESTRUCTIVE_WORDS = ['delete', 'remove', 'destroy', 'spend', 'publish', 'release', 'sell', 'charge', 'refund'];
const TOOLCHEST_READONLY_MARKERS = ['audit', 'status', 'doctor', 'list', 'get', 'read', 'search', 'verify', 'check'];
// Named tools that publish or send to the outside world, beyond the word
// list above: posting to social media, sending email/chat/SMS, and
// committing or opening a PR on GitHub (which would bypass the governed
// push path — repo changes go through stage_patch, never a direct commit).
const TOOLCHEST_BLOCKED_TOOLS = new Set([
  'mkt_social_post',
  'comm_send_email', 'comm_slack_message', 'comm_sms_send',
  'comm_telegram_message', 'comm_discord_message', 'comm_push_notify',
  'vcs_git_commit', 'vcs_github_pr',
]);

export function isDestructiveTool(name) {
  const low = String(name ?? '').toLowerCase();
  if (TOOLCHEST_BLOCKED_TOOLS.has(low)) return true;
  if (!TOOLCHEST_DESTRUCTIVE_WORDS.some((w) => low.includes(w))) return false;
  // A read-only tool that merely mentions a destructive word is not
  // destructive (e.g. vcs_asset_release_audit audits releases).
  return !TOOLCHEST_READONLY_MARKERS.some((m) => low.includes(m));
}

/* --- Spawn/concurrency cap (Jesse, Dec 17, 2026 — leaf-storm root fix) ---
 * Dec 17 the endpoint accumulated 435 tasks / 9.7G (mostly swap): every
 * toolchest bridge fallback spawned a fresh mem20 launcher (~190-345MB)
 * and shell calls spawned unbounded, so 16 agents x tool loops became a
 * 448-task leaf storm that froze the host in swap thrash. Root fix: a
 * hard global semaphore around every child spawn (toolchest bridge +
 * shell) and a concurrency gate on /chat itself. Excess work queues
 * losslessly in-process (FIFO) instead of spawning; nothing is dropped.
 * Caps are env-tunable for the pressure ratchet, clamped 1..16.
 * -------------------------------------------------------------------------- */
function envCap(name, fallback) {
  const n = Number.parseInt(process.env[name] ?? '', 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(16, Math.max(1, n));
}
function makeSlotGate(max) {
  let active = 0;
  const waiters = [];
  return {
    max,
    get active() { return active; },
    get queued() { return waiters.length; },
    async acquire() {
      if (active < max) { active += 1; return; }
      // Slot is transferred by release(): active stays constant.
      await new Promise((resolve) => waiters.push(resolve));
    },
    release() {
      const next = waiters.shift();
      if (next) { next(); return; }
      if (active > 0) active -= 1;
    },
  };
}
const SPAWN_GATE = makeSlotGate(envCap('TEAMZ_SPAWN_CONCURRENCY', 4));
const CHAT_GATE = makeSlotGate(envCap('TEAMZ_CHAT_CONCURRENCY', 4));

const TOOLCHEST_TIMEOUT_MS = 240_000;

async function runBridge(argv, stdinText) {
  await SPAWN_GATE.acquire();
  try {
    return await runBridgeInner(argv, stdinText);
  } finally {
    SPAWN_GATE.release();
  }
}

function runBridgeInner(argv, stdinText) {
  // spawn, not execFile: execFile's `input` option does not deliver stdin
  // to the child in this environment (the bridge's stdin.read() hangs
  // forever), while spawn with an explicit stdin.write + stdin.end works.
  return new Promise((resolve) => {
    const child = spawn(TOOLCHEST_PYTHON, [TOOLCHEST_BRIDGE, ...argv]);
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      resolve({ code: 1, stdout, stderr: `${stderr}toolchest bridge timed out after ${TOOLCHEST_TIMEOUT_MS}ms`, timedOut: true });
    }, TOOLCHEST_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    child.stdout.on('data', (d) => {
      stdout += d;
      if (stdout.length > 1024 * 1024) {
        try { child.kill('SIGTERM'); } catch { /* already gone */ }
      }
    });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: `${stderr}${err instanceof Error ? err.message : String(err)}`, timedOut: false });
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr, timedOut: false });
    });
    try {
      if (stdinText) child.stdin.write(stdinText);
      child.stdin.end();
    } catch {
      // stdin already closed; the bridge reads an empty object then.
    }
  });
}

/**
 * Persistent MCP server (teamz #27, Nov 29, 2026): the live mem20 MCP
 * server speaks streamable HTTP on :8082, and the probe proved it
 * (initialize 149ms, tools/list 70ms, tools/call 24ms, 527 tools —
 * 469ms total, vs ~20-40s per toolchest spawn). The endpoint talks to
 * it directly and keeps the session + tool catalog cached in-process;
 * the bridge stays as the fallback when the HTTP path fails, so a dead
 * mcp-server degrades to slow instead of breaking the toolchest.
 */
const MEM20_MCP_HTTP = process.env.MEM20_MCP_HTTP ?? 'http://127.0.0.1:8082';
const MCP_PROTOCOL_VERSION = '2025-03-26';
const MCP_TOOLS_TTL_MS = 3_600_000;
const MCP_HTTP_TIMEOUT_MS = 10_000;

const mcpHttpState = { sessionId: null, tools: null, toolsAt: 0 };

function mcpParseBody(text) {
  // A response is plain JSON, or SSE: one or more `data: {...}` lines.
  const lines = String(text ?? '').split('\n').filter((l) => l.startsWith('data:'));
  const json = lines.length ? lines.map((l) => l.slice(5).trim()).join('\n') : String(text ?? '');
  return JSON.parse(json);
}

async function mcpHttpPost(body, sessionId) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), MCP_HTTP_TIMEOUT_MS);
  const started = Date.now();
  try {
    const res = await fetch(MEM20_MCP_HTTP, { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
    return { status: res.status, ms: Date.now() - started, sessionId: res.headers.get('mcp-session-id'), text: await res.text() };
  } finally {
    clearTimeout(timer);
  }
}

async function mcpInitialize() {
  const res = await mcpHttpPost({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'teamz-endpoint', version: '1.0.0' } },
  });
  if (res.status !== 200 || !res.sessionId) {
    throw new Error(`mcp initialize failed: HTTP ${res.status}`);
  }
  mcpHttpState.sessionId = res.sessionId;
  await mcpHttpPost({ jsonrpc: '2.0', method: 'notifications/initialized' }, res.sessionId);
  return res.sessionId;
}

async function mcpRequest(method, params, id) {
  if (!mcpHttpState.sessionId) await mcpInitialize();
  let res = await mcpHttpPost({ jsonrpc: '2.0', id, method, params }, mcpHttpState.sessionId);
  if (res.status === 400 || res.status === 404) {
    // The session expired (or the server restarted): re-initialize
    // once and retry, instead of failing the dispatch.
    mcpHttpState.sessionId = null;
    await mcpInitialize();
    res = await mcpHttpPost({ jsonrpc: '2.0', id, method, params }, mcpHttpState.sessionId);
  }
  if (res.status !== 200) throw new Error(`mcp ${method} failed: HTTP ${res.status}`);
  return mcpParseBody(res.text);
}

function mcpDomainFor(name) {
  // Same fallback the bridge uses when surface.json is unavailable:
  // the first word of the tool name.
  return name.includes('_') ? name.split('_', 1)[0] : 'other';
}

export async function mcpListTools() {
  const now = Date.now();
  if (mcpHttpState.tools && now - mcpHttpState.toolsAt < MCP_TOOLS_TTL_MS) return mcpHttpState.tools;
  const body = await mcpRequest('tools/list', {}, 2);
  const tools = (body.result?.tools ?? []).map((t) => {
    const props = t.inputSchema?.properties ?? {};
    return {
      name: t.name,
      domain: mcpDomainFor(t.name),
      description: (t.description ?? '').slice(0, 120),
      args: Object.keys(props).sort(),
    };
  });
  mcpHttpState.tools = tools;
  mcpHttpState.toolsAt = now;
  return tools;
}

export async function mcpCallTool(name, args) {
  const body = await mcpRequest('tools/call', { name, arguments: args ?? {} }, 3);
  if (body.result?.isError) {
    const texts = (body.result.content ?? []).map((c) => c.text ?? '').filter(Boolean);
    throw new Error(texts.join('\n') || `mem20 tool ${name} returned an error`);
  }
  return (body.result?.content ?? []).map((c) => c.text ?? '').join('\n');
}

function searchMcpTools(catalog, query, domain) {
  // Same ranking as the bridge's search_catalog: name matches above
  // description-only matches, then alphabetical, top 10.
  const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  const wanted = String(domain || '').trim().toLowerCase();
  const scored = [];
  for (const tool of catalog) {
    if (wanted && tool.domain.toLowerCase() !== wanted) continue;
    const name = tool.name.toLowerCase();
    const desc = (tool.description ?? '').toLowerCase();
    const hay = `${name} ${desc}`;
    if (words.length && !words.every((w) => hay.includes(w))) continue;
    const nameHits = words.filter((w) => name.includes(w)).length;
    const descHits = words.filter((w) => desc.includes(w)).length;
    scored.push([-nameHits, -descHits, tool.name, tool]);
  }
  scored.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2].localeCompare(b[2]));
  return scored.slice(0, 10).map((s) => s[3]);
}

export async function runToolchestSearch(args) {
  let input;
  try {
    input = JSON.parse(args);
  } catch {
    throw new Error('toolchest_search needs a JSON object like {"query": "memory", "domain": "memory"}');
  }
  const query = typeof input.query === 'string' ? input.query.trim() : '';
  const domain = typeof input.domain === 'string' ? input.domain.trim() : '';
  if (!query && !domain) {
    throw new Error('toolchest_search needs a JSON object like {"query": "memory"} — pass a keyword, a domain, or both');
  }
  const started = Date.now();
  try {
    const catalog = await mcpListTools();
    const tools = searchMcpTools(catalog, query, domain);
    if (tools.length === 0) {
      return `No mem20 tools match ${JSON.stringify(query || domain)} (${catalog.length} tools in the catalog). Try a different keyword or domain.`;
    }
    const lines = tools.map((t) => {
      const desc = String(t.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
      const argList = Array.isArray(t.args) && t.args.length ? ` [args: ${t.args.join(', ')}]` : '';
      return `- ${t.name} (${t.domain})${argList}: ${desc}`;
    });
    log(`toolchest_search via mcp-http: ${tools.length} hits ms=${Date.now() - started}`);
    return `${tools.length} of ${catalog.length} mem20 tools matching ${JSON.stringify(query || domain)}:\n${lines.join('\n')}`;
  } catch (err) {
    // The persistent server is down or unreachable: fall back to the
    // bridge (a fresh spawn, slow) instead of failing the dispatch.
    log(`toolchest_search mcp-http failed, falling back to bridge: ${err instanceof Error ? err.message : String(err)}`);
  }
  const res = await runBridge(['search', query, domain], '');
  if (res.code !== 0) {
    throw new Error(`toolchest_search failed: ${res.stderr.trim().slice(0, 400) || 'bridge exited non-zero'}`);
  }
  let payload;
  try {
    payload = JSON.parse(res.stdout);
  } catch {
    throw new Error('toolchest_search failed: the bridge returned non-JSON output');
  }
  const tools = Array.isArray(payload.tools) ? payload.tools : [];
  if (tools.length === 0) {
    return `No mem20 tools match ${JSON.stringify(query || domain)} (${payload.total ?? '?'} tools in the catalog). Try a different keyword or domain.`;
  }
  const lines = tools.map((t) => {
    const desc = String(t.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
    const argList = Array.isArray(t.args) && t.args.length ? ` [args: ${t.args.join(', ')}]` : '';
    return `- ${t.name} (${t.domain})${argList}: ${desc}`;
  });
  return `${tools.length} of ${payload.total ?? '?'} mem20 tools matching ${JSON.stringify(query || domain)}:\n${lines.join('\n')}`;
}

export async function runToolchestCall(args) {
  let input;
  try {
    input = JSON.parse(args);
  } catch {
    throw new Error('toolchest_call needs a JSON object like {"tool": "memory_status", "arguments": {}}');
  }
  const tool = typeof input.tool === 'string' ? input.tool.trim() : '';
  if (!tool) {
    throw new Error('toolchest_call needs a JSON object like {"tool": "memory_status", "arguments": {}}');
  }
  if (!/^[A-Za-z0-9_]+$/.test(tool)) {
    throw new Error(`toolchest_call refused: bad tool name ${JSON.stringify(tool)} — tool names are letters, digits, and underscores only`);
  }
  if (isDestructiveTool(tool)) {
    throw new Error(`toolchest_call refused: ${tool} is a destructive action (delete, remove, destroy, spend, publish, release, sell, charge, refund) or publishes outside mem20 — not available through the toolchest`);
  }
  const toolArgs = input.arguments && typeof input.arguments === 'object' && !Array.isArray(input.arguments) ? input.arguments : {};
  const started = Date.now();
  try {
    const result = await mcpCallTool(tool, toolArgs);
    log(`toolchest_call via mcp-http: ${tool} ms=${Date.now() - started}`);
    return `${tool}:\n${result}`;
  } catch (err) {
    // The persistent server is down or unreachable: fall back to the
    // bridge (a fresh spawn, slow) instead of failing the dispatch.
    // A tool the server itself refused (isError) is also retried here
    // — the bridge returns the same refusal as text, so the agent sees
    // the same answer either way.
    log(`toolchest_call mcp-http failed for ${tool}, falling back to bridge: ${err instanceof Error ? err.message : String(err)}`);
  }
  const res = await runBridge(['call', tool], JSON.stringify(toolArgs));
  if (res.code === 2) {
    // The bridge refused it (its own destructive check).
    throw new Error(`toolchest_call refused: ${res.stderr.trim().slice(0, 400)}`);
  }
  if (res.code !== 0) {
    throw new Error(`toolchest_call failed: ${res.stderr.trim().slice(0, 400) || 'bridge exited non-zero'}`);
  }
  let payload;
  try {
    payload = JSON.parse(res.stdout);
  } catch {
    throw new Error('toolchest_call failed: the bridge returned non-JSON output');
  }
  const result = typeof payload.result === 'string' ? payload.result : JSON.stringify(payload);
  return `${tool}:\n${result}`;
}

/**
 * Fetch a public URL and return its text — the Website Currency Agent's
 * way to read the LIVE site. It had no fetch tool: it could only read
 * the repo's docs/ copy via repo_read and guess at what the site shows,
 * so a stale or broken live page was invisible to it. HTML is stripped
 * to text; other text types come back raw. Returns at most ~8000 chars.
 *
 * SSRF guard: public http(s) only. localhost and private / loopback /
 * link-local addresses are refused, the hostname is resolved and every
 * address checked, and the check re-runs on every redirect hop (max 3
 * hops, redirects followed manually). 10s per fetch, 2 MB body cap.
 * `FETCH_URL_ALLOW_LOCAL=1` skips the address check — tests only, for a
 * local fixture server; never set on the live service.
 */
const FETCH_URL_TIMEOUT_MS = 10_000;
const FETCH_URL_MAX_CHARS = 8000;
const FETCH_URL_MAX_REDIRECTS = 3;
const FETCH_URL_MAX_BYTES = 2_000_000;

function isPrivateIp(ip) {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 0) return true;
    return false;
  }
  if (v === 6) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) return true; // fe80::/10
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true; // fc00::/7
    return false;
  }
  return true; // not an IP at all — treat as unsafe
}

async function assertPublicUrl(url) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`fetch_url refused: only http(s) URLs, got ${url.protocol}`);
  }
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) {
    throw new Error('fetch_url refused: localhost is not a public URL');
  }
  if (process.env.FETCH_URL_ALLOW_LOCAL === '1') return; // tests only
  if (isIP(host)) {
    if (isPrivateIp(host)) throw new Error(`fetch_url refused: ${host} is not a public address`);
    return;
  }
  let addresses;
  try {
    addresses = await lookup(host, { all: true });
  } catch {
    throw new Error(`fetch_url refused: cannot resolve ${host}`);
  }
  if (addresses.length === 0 || addresses.some((a) => isPrivateIp(a.address))) {
    throw new Error(`fetch_url refused: ${host} resolves to a non-public address`);
  }
}

function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export async function runFetchUrl(args) {
  let input;
  try {
    input = JSON.parse(args);
  } catch {
    throw new Error('fetch_url needs a JSON object like {"url": "https://mem20.com/"}');
  }
  const raw = typeof input.url === 'string' ? input.url.trim() : '';
  if (!raw) throw new Error('fetch_url needs a JSON object like {"url": "https://mem20.com/"}');
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`fetch_url refused: not a URL: ${JSON.stringify(raw)}`);
  }
  let current = url;
  let res;
  for (let hop = 0; hop <= FETCH_URL_MAX_REDIRECTS; hop++) {
    await assertPublicUrl(current);
    try {
      res = await fetch(current, {
        headers: { 'User-Agent': 'Teamz fetch_url (mem20 agent)' },
        redirect: 'manual',
        signal: AbortSignal.timeout(FETCH_URL_TIMEOUT_MS),
      });
    } catch (err) {
      throw new Error(`fetch_url: ${current} unreachable (${err instanceof Error ? err.message : String(err)})`);
    }
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers.get('location');
      if (!location) throw new Error(`fetch_url refused: redirect without a Location at ${current}`);
      if (hop === FETCH_URL_MAX_REDIRECTS) throw new Error(`fetch_url refused: redirect limit reached at ${current}`);
      current = new URL(location, current);
      continue;
    }
    break;
  }
  if (!res.ok) throw new Error(`fetch_url: ${current} returned HTTP ${res.status}`);
  const length = Number(res.headers.get('content-length') ?? 0);
  if (length > FETCH_URL_MAX_BYTES) throw new Error(`fetch_url refused: ${current} is too large (${length} bytes)`);
  const body = await res.text();
  if (body.length > FETCH_URL_MAX_BYTES) throw new Error(`fetch_url refused: ${current} is too large`);
  const type = (res.headers.get('content-type') ?? '').toLowerCase();
  const text = type.includes('text/html') ? htmlToText(body) : body;
  const out = text.slice(0, FETCH_URL_MAX_CHARS);
  return `${current} (HTTP ${res.status}, ${body.length} chars total):\n${out}${text.length > FETCH_URL_MAX_CHARS ? '\n…[truncated]' : ''}`;
}

/**
 * Stage ONE small patch for a job's implement stage. Args JSON:
 * {"jobId", "file", "oldText", "newText", "message"}. Writes a patch
 * JSON under PATCH_DIR — it never touches the repo. The push script
 * applies it only after Reviewer approval. Refuses unless the job
 * exists in the runner state AND is currently sitting on its implement
 * stage, so a patch can only be staged for the job that is actually
 * producing a change right now.
 */
export function runStagePatch(args) {
  let input;
  try {
    input = JSON.parse(args);
  } catch {
    throw new Error(
      'stage_patch needs a JSON object like {"jobId": "job-...", "file": "docs/x.md", "oldText": "...", "newText": "...", "message": "docs: fix ..."}',
    );
  }
  const { jobId, file, oldText, newText, message } = input ?? {};
  if (typeof jobId !== 'string' || !JOB_ID_RE.test(jobId)) {
    throw new Error('stage_patch refused: jobId must look like "job-..." (see the runner context in your prompt)');
  }
  if (typeof oldText !== 'string' || !oldText || oldText.length > MAX_OLD_TEXT_CHARS) {
    throw new Error(`stage_patch refused: oldText must be 1–${MAX_OLD_TEXT_CHARS} chars`);
  }
  if (typeof newText !== 'string' || !newText || newText.length > MAX_NEW_TEXT_CHARS) {
    throw new Error(`stage_patch refused: newText must be 1–${MAX_NEW_TEXT_CHARS} chars`);
  }
  if (
    typeof message !== 'string' ||
    !message.trim() ||
    message.trim().length > MAX_MESSAGE_CHARS ||
    /\n/.test(message)
  ) {
    throw new Error(`stage_patch refused: message must be one line, 1–${MAX_MESSAGE_CHARS} chars`);
  }
  const resolved = resolveRepoPath(file);
  if (!resolved) {
    throw new Error(`stage_patch refused: bad path ${JSON.stringify(file)} — relative paths inside the repo only`);
  }
  if (
    pathBlocked(resolved.rel, {
      segments: PATCH_BLOCKED_SEGMENTS,
      prefixes: PATCH_BLOCKED_PREFIXES,
      names: PATCH_BLOCKED_NAMES,
      suffixes: PATCH_BLOCKED_SUFFIXES,
    })
  ) {
    throw new Error(
      `stage_patch refused: ${resolved.rel} is blocked — workflow files, requirements.txt, and secrets are never pushed by this path`,
    );
  }
  let state;
  try {
    state = loadRunnerStateJson();
  } catch (err) {
    throw new Error(
      `stage_patch refused: cannot read runner state — ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const job = (state.jobs ?? []).find((j) => j.id === jobId);
  if (!job) throw new Error(`stage_patch refused: unknown job "${jobId}"`);
  const current = job.stages?.[job.currentStageIndex];
  if (!current || current.stage !== 'implement') {
    throw new Error(
      `stage_patch refused: job "${jobId}" is not on its implement stage (current: ${current?.stage ?? 'done'})`,
    );
  }
  let text;
  try {
    text = readFileSync(resolved.abs, 'utf-8');
  } catch {
    throw new Error(`stage_patch: cannot read ${resolved.rel} — no such file in the repo`);
  }
  const occurrences = countOccurrences(text, oldText);
  if (occurrences !== 1) {
    throw new Error(
      `stage_patch refused: oldText occurs ${occurrences} times in ${resolved.rel} — it must occur exactly once (re-read the file and copy the exact text)`,
    );
  }
  const patch = {
    jobId,
    file: resolved.rel,
    oldText,
    newText,
    message: message.trim(),
    stagedAt: new Date().toISOString(),
  };
  const path = `${PATCH_DIR}/${jobId}.json`;
  writeFileDurableSync(path, JSON.stringify(patch, null, 2) + '\n');
  const added = newText.split('\n').length;
  const removed = oldText.split('\n').length;
  log(`patch staged: job=${jobId} file=${resolved.rel} (${removed}→${added} lines)`);
  return `patch staged for job ${jobId}: ${resolved.rel} (${removed} line(s) → ${added} line(s)). It is NOT in the repo yet — the governed push step commits and pushes it only after the Reviewer approves the push. Reply with a one-paragraph summary of the change for the record.`;
}

/* --- Shell: the basic tool Jesse asked for first (teamz #29, Nov 28, 2026).
 * Agents run a command as the teamz user — gh, file reads/writes, git —
 * so they can route around blockers instead of stopping. Three guards:
 *  • Clean env: the endpoint's own environment holds provider keys, so
 *    the child gets only PATH (with /usr/local/bin, where gh lives),
 *    HOME, USER and LANG — never the parent env.
 *  • Bounded: 30s timeout (killed, partial output kept) and ~4000 chars
 *    of output, so one command can never flood the context.
 *  • Non-zero exit is an observation, not an error: the model sees the
 *    exit code and the stderr and can fix its command and retry.
 * -------------------------------------------------------------------------- */

const SHELL_TIMEOUT_MS = 30_000;
const SHELL_OUTPUT_MAX = 4000;
const SHELL_BUFFER_MAX = 64 * 1024;
const SHELL_HOME = '/var/lib/teamz-runner';
const SHELL_ENV = {
  PATH: '/usr/local/bin:/usr/bin:/bin',
  HOME: SHELL_HOME,
  USER: 'teamz',
  LANG: 'C.UTF-8',
};

export async function runShell(args, opts = {}) {
  await SPAWN_GATE.acquire();
  try {
    return await runShellInner(args, opts);
  } finally {
    SPAWN_GATE.release();
  }
}

function runShellInner(args, opts = {}) {
  let input;
  try {
    input = JSON.parse(args);
  } catch {
    throw new Error('shell needs a JSON object like {"command": "gh repo view bythewayz66-glitch/teamz --json nameWithOwner"}');
  }
  const command = typeof input?.command === 'string' ? input.command.trim() : '';
  if (!command) throw new Error('shell needs a "command" string');
  const cwd = typeof input?.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : SHELL_HOME;
  // Per-job read scoping (Jesse, Dec 4, 2026 — the tool-call leak):
  // a command that references a repo path outside this implement
  // job's scope is refused before it runs, with the scope named.
  // No scope in opts means unscoped — the command runs as before.
  const shellScope = opts.readScope ?? null;
  if (shellScope) {
    const refusal = shellScopeRefusal(command, cwd, shellScope);
    if (refusal) throw new Error(refusal);
  }
  const timeoutMs = opts.timeoutMs ?? SHELL_TIMEOUT_MS;
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let child;
    try {
      child = spawn('sh', ['-c', command], { cwd, env: SHELL_ENV });
    } catch (err) {
      resolve(`shell failed to start: ${err.message}`);
      return;
    }
    const finish = (code, timedOut) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      let out = stdout;
      if (stderr) out += (out ? '\n--- stderr ---\n' : '') + stderr;
      if (out.length > SHELL_OUTPUT_MAX) {
        out = out.slice(0, SHELL_OUTPUT_MAX) + `\n[output truncated at ${SHELL_OUTPUT_MAX} chars]`;
      }
      const head = timedOut ? `exit timed-out (killed after ${timeoutMs}ms)` : `exit ${code}`;
      resolve(`${head}\n${out}`.trimEnd());
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      finish(null, true);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    const onData = (target) => (d) => {
      if (target === 'out') stdout += d;
      else stderr += d;
      if (stdout.length + stderr.length > SHELL_BUFFER_MAX) {
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
        finish(null, true);
      }
    };
    child.stdout.on('data', onData('out'));
    child.stderr.on('data', onData('err'));
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(`shell failed to start: ${err.message}`);
    });
    child.on('close', (code) => finish(code, false));
  });
}

function log(message) {
  const line = `${new Date().toISOString()} ${message}`;
  console.log(line);
  try {
    mkdirSync(dirname(LOG_PATH), { recursive: true });
    appendFileSync(LOG_PATH, line + '\n', 'utf-8');
  } catch {
    // Journal still has it.
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ===========================================================================
 * Tools — ported from src/lib/tools.ts (plain JavaScript, no TS imports).
 * executeTool never throws: unknown tools, network failures and tool-side
 * errors all come back as { ok: false, output } so the loop can feed the
 * failure to the model as an observation and let it recover.
 * ========================================================================= */

const TOOL_TIMEOUT_MS = 10_000;

function fetchWithTimeout(url, options = {}) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(TOOL_TIMEOUT_MS) });
}

/* --- Calculator: local, no network. Small recursive-descent parser:
 * numbers, + - * / % ^, parentheses, unary minus, sqrt/abs/min/max and the
 * constants pi/e. Anything it cannot parse is an error, never a guess.
 * Never eval(). ----------------------------------------------------------- */

function tokenize(input) {
  const tokens = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch === ' ' || ch === '\t') {
      i++;
      continue;
    }
    if ((ch >= '0' && ch <= '9') || ch === '.') {
      let num = '';
      while (i < input.length && ((input[i] >= '0' && input[i] <= '9') || input[i] === '.')) {
        num += input[i++];
      }
      const value = Number(num);
      if (!Number.isFinite(value)) throw new Error(`not a number: ${num}`);
      tokens.push({ kind: 'num', value });
      continue;
    }
    if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) {
      let ident = '';
      while (i < input.length && /[a-zA-Z]/.test(input[i])) ident += input[i++];
      tokens.push({ kind: 'ident', value: ident.toLowerCase() });
      continue;
    }
    if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '%' || ch === '^') {
      tokens.push({ kind: 'op', value: ch });
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen' });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen' });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma' });
      i++;
      continue;
    }
    throw new Error(`unexpected character: ${ch}`);
  }
  return tokens;
}

const CALC_FUNCTIONS = {
  sqrt: (x) => {
    if (x < 0) throw new Error('sqrt of a negative number');
    return Math.sqrt(x);
  },
  abs: (x) => Math.abs(x),
  min: (...xs) => Math.min(...xs),
  max: (...xs) => Math.max(...xs),
  floor: (x) => Math.floor(x),
  ceil: (x) => Math.ceil(x),
  round: (x) => Math.round(x),
};

const CALC_CONSTANTS = { pi: Math.PI, e: Math.E };

/** Parse and evaluate a math expression. Throws on anything invalid. */
export function evaluateExpression(input) {
  const expr = input.trim();
  if (!expr) throw new Error('empty expression');
  const tokens = tokenize(expr);
  let pos = 0;

  const peek = () => tokens[pos];
  const next = () => tokens[pos++];

  function parseExpr() {
    let value = parseTerm();
    for (;;) {
      const t = peek();
      if (t?.kind === 'op' && (t.value === '+' || t.value === '-')) {
        next();
        const rhs = parseTerm();
        value = t.value === '+' ? value + rhs : value - rhs;
      } else {
        return value;
      }
    }
  }

  function parseTerm() {
    let value = parseFactor();
    for (;;) {
      const t = peek();
      if (t?.kind === 'op' && (t.value === '*' || t.value === '/' || t.value === '%')) {
        next();
        const rhs = parseFactor();
        if (t.value === '*') value *= rhs;
        else if (t.value === '/') {
          if (rhs === 0) throw new Error('division by zero');
          value /= rhs;
        } else {
          if (rhs === 0) throw new Error('modulo by zero');
          value %= rhs;
        }
      } else {
        return value;
      }
    }
  }

  // ^ is right-associative: 2^3^2 = 2^(3^2).
  function parseFactor() {
    const base = parseUnary();
    const t = peek();
    if (t?.kind === 'op' && t.value === '^') {
      next();
      return Math.pow(base, parseFactor());
    }
    return base;
  }

  function parseUnary() {
    const t = peek();
    if (t?.kind === 'op' && t.value === '-') {
      next();
      return -parseUnary();
    }
    if (t?.kind === 'op' && t.value === '+') {
      next();
      return parseUnary();
    }
    return parsePrimary();
  }

  function parsePrimary() {
    const t = next();
    if (!t) throw new Error('unexpected end of expression');
    if (t.kind === 'num') return t.value;
    if (t.kind === 'lparen') {
      const value = parseExpr();
      const close = next();
      if (!close || close.kind !== 'rparen') throw new Error('missing closing parenthesis');
      return value;
    }
    if (t.kind === 'ident') {
      if (t.value in CALC_CONSTANTS && peek()?.kind !== 'lparen') return CALC_CONSTANTS[t.value];
      const fn = CALC_FUNCTIONS[t.value];
      if (!fn) throw new Error(`unknown function or constant: ${t.value}`);
      const open = next();
      if (!open || open.kind !== 'lparen') throw new Error(`expected ( after ${t.value}`);
      const args = [];
      if (peek()?.kind !== 'rparen') {
        args.push(parseExpr());
        while (peek()?.kind === 'comma') {
          next();
          args.push(parseExpr());
        }
      }
      const close = next();
      if (!close || close.kind !== 'rparen') throw new Error(`missing ) after ${t.value}(`);
      return fn(...args);
    }
    throw new Error(`unexpected token: ${t.kind}`);
  }

  const value = parseExpr();
  if (pos < tokens.length) throw new Error('trailing characters after expression');
  if (!Number.isFinite(value)) throw new Error('result is not a finite number');
  return value;
}

async function runCalculator(args) {
  const value = evaluateExpression(args);
  const shown = Number.isInteger(value) ? String(value) : String(Math.round(value * 1e10) / 1e10);
  return `${args.trim()} = ${shown}`;
}

/* --- Wikipedia: keyless REST summary API. Tries the query as a page title
 * first; on a miss, falls back to the OpenSearch API to find the
 * best-matching title, then summarises that. ------------------------------ */

const WIKI_SUMMARY = 'https://en.wikipedia.org/api/rest_v1/page/summary/';
const WIKI_SEARCH = 'https://en.wikipedia.org/w/api.php';
const WIKI_UA = { Accept: 'application/json', 'User-Agent': 'teamz-agent/1.0 (https://mem20.com)' };

async function fetchWikiSummary(title) {
  const res = await fetchWithTimeout(`${WIKI_SUMMARY}${encodeURIComponent(title)}`, {
    headers: WIKI_UA,
  });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Wikipedia returned ${res.status}`);
  return await res.json();
}

async function runWikipedia(args) {
  const query = args.trim();
  if (!query) throw new Error('wikipedia needs a search term, e.g. "Ada Lovelace"');
  let summary = await fetchWikiSummary(query);
  if (!summary) {
    const searchUrl =
      `${WIKI_SEARCH}?action=opensearch&search=${encodeURIComponent(query)}` +
      '&limit=1&namespace=0&format=json';
    const res = await fetchWithTimeout(searchUrl, { headers: WIKI_UA });
    if (!res.ok) throw new Error(`Wikipedia search returned ${res.status}`);
    const data = await res.json();
    const titles = Array.isArray(data) && Array.isArray(data[1]) ? data[1] : [];
    const best = titles.find((t) => typeof t === 'string');
    if (!best) return `No Wikipedia article found for "${query}".`;
    summary = await fetchWikiSummary(best);
    if (!summary) return `No Wikipedia article found for "${query}".`;
  }
  const extract = (summary.extract ?? '').trim();
  const url = summary.content_urls?.desktop?.page ?? '';
  const head = summary.title ? `${summary.title}` : query;
  const body = extract ? extract.slice(0, 1200) : 'No summary available for this article.';
  return url ? `${head}\n${body}\nRead more: ${url}` : `${head}\n${body}`;
}

/* --- Weather: keyless Open-Meteo. Geocoding API turns a place name into
 * coordinates, then the forecast API returns current conditions plus a
 * 3-day outlook. ------------------------------------------------------------ */

const GEOCODE_URL = 'https://geocoding-api.open-meteo.com/v1/search';
const FORECAST_URL = 'https://api.open-meteo.com/v1/forecast';

const WMO_CODE = {
  0: 'clear sky',
  1: 'mainly clear',
  2: 'partly cloudy',
  3: 'overcast',
  45: 'fog',
  48: 'depositing rime fog',
  51: 'light drizzle',
  53: 'moderate drizzle',
  55: 'dense drizzle',
  56: 'light freezing drizzle',
  57: 'dense freezing drizzle',
  61: 'slight rain',
  63: 'moderate rain',
  65: 'heavy rain',
  66: 'light freezing rain',
  67: 'heavy freezing rain',
  71: 'slight snow',
  73: 'moderate snow',
  75: 'heavy snow',
  77: 'snow grains',
  80: 'slight rain showers',
  81: 'moderate rain showers',
  82: 'violent rain showers',
  85: 'slight snow showers',
  86: 'heavy snow showers',
  95: 'thunderstorm',
  96: 'thunderstorm with slight hail',
  99: 'thunderstorm with heavy hail',
};

function describeWeather(code) {
  return WMO_CODE[code] ?? `weather code ${code}`;
}

async function runWeather(args) {
  const place = args.trim();
  if (!place) throw new Error('weather needs a place name, e.g. "Denver"');
  const geoUrl = `${GEOCODE_URL}?name=${encodeURIComponent(place)}&count=1&language=en&format=json`;
  const geoRes = await fetchWithTimeout(geoUrl, { headers: { Accept: 'application/json' } });
  if (!geoRes.ok) throw new Error(`Open-Meteo geocoding returned ${geoRes.status}`);
  const geo = await geoRes.json();
  const hit = geo.results?.[0];
  if (!hit || typeof hit.latitude !== 'number' || typeof hit.longitude !== 'number') {
    return `Could not find a place called "${place}".`;
  }
  const label = [hit.name, hit.admin1, hit.country].filter(Boolean).join(', ');
  const fcUrl =
    `${FORECAST_URL}?latitude=${hit.latitude}&longitude=${hit.longitude}` +
    '&current=temperature_2m,relative_humidity_2m,apparent_temperature,wind_speed_10m,weather_code' +
    '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max' +
    '&timezone=auto&forecast_days=3';
  const fcRes = await fetchWithTimeout(fcUrl, { headers: { Accept: 'application/json' } });
  if (!fcRes.ok) throw new Error(`Open-Meteo forecast returned ${fcRes.status}`);
  const fc = await fcRes.json();
  const cur = fc.current ?? {};
  const lines = [`Weather in ${label}:`];
  const now = [];
  if (typeof cur.temperature_2m === 'number') {
    now.push(
      typeof cur.apparent_temperature === 'number'
        ? `${cur.temperature_2m}°C (feels like ${cur.apparent_temperature}°C)`
        : `${cur.temperature_2m}°C`,
    );
  }
  if (typeof cur.weather_code === 'number') now.push(describeWeather(cur.weather_code));
  if (typeof cur.relative_humidity_2m === 'number') now.push(`humidity ${cur.relative_humidity_2m}%`);
  if (typeof cur.wind_speed_10m === 'number') now.push(`wind ${cur.wind_speed_10m} km/h`);
  lines.push(now.length ? `Now: ${now.join(', ')}.` : 'Current conditions unavailable.');
  const daily = fc.daily;
  const days = daily?.time ?? [];
  for (let i = 0; i < Math.min(days.length, 3); i++) {
    const hi = daily?.temperature_2m_max?.[i];
    const lo = daily?.temperature_2m_min?.[i];
    const pop = daily?.precipitation_probability_max?.[i];
    const parts = [];
    if (typeof hi === 'number' && typeof lo === 'number') parts.push(`${lo}°C – ${hi}°C`);
    if (typeof pop === 'number') parts.push(`${pop}% chance of precipitation`);
    if (parts.length) lines.push(`${days[i]}: ${parts.join(', ')}.`);
  }
  return lines.join('\n');
}

/* --- Web search: Linkup first, Bing then DuckDuckGo as the fallback,
 * DDG instant answers last. Real results, never faked: Linkup returns
 * ranked sources with content snippets; the scrapers return plain HTML
 * with result links. The parser pulls the top results out and the tool
 * reports exactly what came back (or that nothing came back). This is
 * what the Provider Researcher uses to find candidate providers.
 *
 * Linkup (Jesse, Nov 26, 2026): POST https://api.linkup.so/v1/search
 * with Authorization: Bearer <LINKUP_API_KEY>, body {q, depth: "fast",
 * outputType: "searchResults", maxResults: 5}. "fast" is Linkup's
 * recommended default for agentic use (~1s, $0.005/call on the $20
 * starting credit). If the key is unset, or Linkup fails / returns
 * nothing / is out of credits (429), fall back to the scrapers —
 * never crash, never log the key.
 *
 * Honest limits, found live Nov 26, 2026:
 *  - DDG Lite uses SINGLE-quoted attributes (class='result-link');
 *    the first version of this parser only matched double quotes and
 *    returned nothing. Fixed.
 *  - DDG serves results only intermittently from this server IP: it
 *    answered once, then returned zero result links on 8 consecutive
 *    tries (Lite and HTML alike). Bing answered 17-19 results on every
 *    probe from the same IP, so Bing is the scraping primary and DDG
 *    the fallback. Bing's title links are bing.com/ck/a redirects;
 *    they still land on the destination when followed, so they are
 *    returned as-is.
 *  - No Exa key exists (EXA_API_KEY is not set), so Exa is not wired. --- */

const LINKUP_SEARCH = 'https://api.linkup.so/v1/search';

const DDG_LITE = 'https://lite.duckduckgo.com/lite/?q=';
const DDG_HTML = 'https://html.duckduckgo.com/html/?q=';
const DDG_JSON = 'https://api.duckduckgo.com/?format=json&no_html=1&q=';
const BING = 'https://www.bing.com/search?q=';

function decodeEntities(s) {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ');
}

function resolveDdgHref(rawHref) {
  let href = decodeEntities(rawHref);
  // DDG wraps destinations as //duckduckgo.com/l/?uddg=<url-encoded>.
  try {
    const u = new URL(href.startsWith('//') ? `https:${href}` : href, 'https://duckduckgo.com');
    const uddg = u.searchParams.get('uddg');
    if (uddg) href = uddg;
  } catch {
    // Keep the raw href; the https check below drops it if unusable.
  }
  return href;
}

function parseDdgLite(html) {
  const results = [];
  // DDG Lite anchors look like:
  //   <a rel="nofollow" href="//duckduckgo.com/l/?uddg=…&amp;rut=…" class='result-link'>Title</a>
  // Attributes come in either order and quotes vary, so match the whole
  // anchor first, then pull the href out of its attributes.
  const re = /<a\b([^>]*)>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html)) && results.length < 5) {
    const attrs = m[1];
    if (!/class=["']result-link["']/.test(attrs)) continue;
    const hrefMatch = /href=["']([^"']+)["']/.exec(attrs);
    if (!hrefMatch) continue;
    const href = resolveDdgHref(hrefMatch[1]);
    const title = decodeEntities(m[2].replace(/<[^>]+>/g, '').trim());
    if (!title || !/^https?:\/\//.test(href)) continue;
    results.push({ title, href });
  }
  return results;
}

function parseDdgHtml(html) {
  const results = [];
  const re = /class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(html)) && results.length < 5) {
    const href = resolveDdgHref(m[1]);
    const title = decodeEntities(m[2].replace(/<[^>]+>/g, '').trim());
    if (!title) continue;
    if (!/^https?:\/\//.test(href)) continue;
    results.push({ title, href });
  }
  return results;
}

function parseBing(html) {
  const results = [];
  // Bing results are <li class="b_algo"> blocks; the title link is the
  // <h2><a href="...">Title</a></h2> inside. The href is a Bing redirect
  // (bing.com/ck/a?...); it still lands on the destination when followed,
  // so it is returned as-is.
  const re = /<li class="b_algo"[\s\S]*?<h2><a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a><\/h2>/g;
  let m;
  while ((m = re.exec(html)) && results.length < 5) {
    const href = decodeEntities(m[1]);
    const title = decodeEntities(m[2].replace(/<[^>]+>/g, '').trim());
    if (!title || !/^https?:\/\//.test(href)) continue;
    results.push({ title, href });
  }
  return results;
}

function parseDdgJson(data) {
  const results = [];
  // api.duckduckgo.com instant answers: an Abstract and RelatedTopics.
  // Only useful for encyclopedic queries; repo-specific queries come
  // back empty, so this is a last resort, never a primary.
  if (data?.AbstractURL && data?.AbstractText) {
    results.push({ title: data.AbstractText.slice(0, 200), href: data.AbstractURL });
  }
  for (const t of data?.RelatedTopics ?? []) {
    if (results.length >= 5) break;
    if (t?.FirstURL && t?.Text) results.push({ title: t.Text.slice(0, 200), href: t.FirstURL });
  }
  return results;
}

function parseLinkup(data) {
  // Linkup searchResults: { results: [{ name, url, content, type }] }.
  // Text results carry a content snippet; image results have no content
  // and are skipped. Keep at most 5, same as the scrapers.
  const results = [];
  for (const r of data?.results ?? []) {
    if (results.length >= 5) break;
    if (!r || r.type === 'image') continue;
    if (!r.url || !r.name) continue;
    if (!/^https?:\/\//.test(r.url)) continue;
    const snippet = typeof r.content === 'string' ? r.content.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
    results.push({ title: r.name, href: r.url, snippet });
  }
  return results;
}

async function searchLinkup(query) {
  // Returns the parsed results, or null when Linkup is unavailable for
  // any reason (no key, HTTP error, empty results, out of credits) so
  // the caller falls through to the scrapers. Never throws, never logs
  // the key. The key is read here, not at load, so a restart picks up
  // a newly added key and tests can toggle it.
  const key = (process.env.LINKUP_API_KEY ?? '').trim();
  if (!key) return null;
  try {
    const res = await fetchWithTimeout(LINKUP_SEARCH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ q: query, depth: 'fast', outputType: 'searchResults', maxResults: 5 }),
    });
    if (!res.ok) {
      log(`web_search (linkup): HTTP ${res.status}, trying next source`);
      return null;
    }
    return parseLinkup(await res.json());
  } catch (err) {
    log(`web_search (linkup) failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

function formatSearchResults(results) {
  // One numbered line per result: title, URL, and — when the source
  // provides one (Linkup) — a short content snippet. Scraped results
  // have no snippet, so they keep the old two-line shape.
  return results
    .map((r, i) => {
      const line = `${i + 1}. ${r.title}\n   ${r.href}`;
      return r.snippet ? `${line}\n   ${r.snippet}` : line;
    })
    .join('\n');
}

async function runWebSearch(args) {
  const query = args.trim();
  if (!query) throw new Error('web_search needs a query, e.g. "keyless free LLM API no api key"');
  // Linkup first (real search API, sourced results) when a key is set.
  const linkup = await searchLinkup(query);
  if (linkup && linkup.length > 0) return formatSearchResults(linkup);
  const ddgHeaders = { Accept: 'text/html', 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) teamz-agent/1.0' };
  const bingHeaders = { Accept: 'text/html', 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:128.0) Gecko/20100101 Firefox/128.0' };
  // Bing first among the scrapers (it answers reliably from this server
  // IP), DuckDuckGo Lite and HTML as the fallback, DDG instant answers
  // last. DDG Lite is retried once: it serves results intermittently
  // from this IP and a second attempt often lands in a good phase.
  const sources = [
    ['bing', `${BING}${encodeURIComponent(query)}`, parseBing, bingHeaders, false],
    ['lite', `${DDG_LITE}${encodeURIComponent(query)}`, parseDdgLite, ddgHeaders, true],
    ['html', `${DDG_HTML}${encodeURIComponent(query)}`, parseDdgHtml, ddgHeaders, false],
  ];
  for (const [label, url, parse, headers, retry] of sources) {
    for (let attempt = 0; attempt < (retry ? 2 : 1); attempt++) {
      try {
        const res = await fetchWithTimeout(url, { headers });
        if (!res.ok) {
          log(`web_search (${label}): HTTP ${res.status}, trying next source`);
          break;
        }
        const results = parse(await res.text());
        if (results.length > 0) {
          return formatSearchResults(results);
        }
        log(`web_search (${label}): no results parsed, trying next source`);
        if (attempt === 0 && retry) await new Promise((r) => setTimeout(r, 1500));
      } catch (err) {
        log(`web_search (${label}) failed: ${err instanceof Error ? err.message : String(err)}`);
        break;
      }
    }
  }
  // Last resort: DDG instant answers (encyclopedic queries only).
  try {
    const res = await fetchWithTimeout(`${DDG_JSON}${encodeURIComponent(query)}`, {
      headers: { Accept: 'application/json' },
    });
    if (res.ok) {
      const results = parseDdgJson(await res.json());
      if (results.length > 0) {
        return formatSearchResults(results);
      }
    }
  } catch (err) {
    log(`web_search (ddg-json) failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  return `No web results found for "${query}".`;
}

/* --- Registry: the tools the endpoint offers. ---------------------------- */

/* --- 99 tools ported from src/lib/tools.ts (Dec 1, 2026) ---
 * Same names, descriptions, usage and behavior as the browser
 * registry. Kept in per-category blocks so the two registries
 * can be compared name-for-name. --- */

/* ---------------------------------------------------------------------------
 * Reference tools — dictionaries, countries, money, time, space, papers,
 * books, facts and predictions from keyless public APIs.
 *
 * Ported from ../reference.ts to plain JavaScript for the server agent.
 * fetch() calls use the agent's fetchWithTimeout() helper (defined in
 * agent.mjs); it is NOT redefined here.
 * ------------------------------------------------------------------------- */

async function ref_fetchJson(url, service) {
  const res = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`${service} returned ${res.status}`);
  return await res.json();
}

async function ref_fetchJsonOrNull(url, service) {
  const res = await fetchWithTimeout(url, { headers: { Accept: 'application/json' } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${service} returned ${res.status}`);
  return await res.json();
}

function ref_wordList(items, limit) {
  if (!Array.isArray(items)) return [];
  const words = [];
  for (const item of items) {
    const w = item?.word;
    if (typeof w === 'string' && w) words.push(w);
    if (words.length >= limit) break;
  }
  return words;
}

function ref_parseLatLng(args, tool, example) {
  const m = args.trim().match(/^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/);
  if (!m) {
    throw new Error(`${tool} needs latitude and longitude, e.g. "${example}"`);
  }
  const lat = Number(m[1]);
  const lng = Number(m[2]);
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw new Error(
      `${tool} needs a latitude between -90 and 90 and a longitude between -180 and 180, e.g. "${example}"`,
    );
  }
  return { lat, lng };
}

function ref_decodeHtml(s) {
  return s
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#(\d+);/g, (_m, code) => String.fromCharCode(Number(code)));
}

function ref_dayOfYear(year, month, day) {
  const start = Date.UTC(year, 0, 1);
  const date = Date.UTC(year, month - 1, day);
  return Math.round((date - start) / 86400000) + 1;
}

function ref_formatInt(n) {
  return new Intl.NumberFormat('en-US').format(n);
}

function ref_singleWord(args, tool, example) {
  const word = args.trim().split(/\s+/)[0] ?? '';
  if (!word || !/^[A-Za-z][A-Za-z-]*$/.test(word)) {
    throw new Error(`${tool} needs a single word, e.g. "${example}"`);
  }
  return word;
}

async function ref_runDictionary(args) {
  const word = ref_singleWord(args, 'dictionary', 'serendipity');
  const data = await ref_fetchJsonOrNull(
    `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`,
    'Dictionary API',
  );
  if (!data || !Array.isArray(data) || data.length === 0) {
    return `No dictionary entry found for "${word}".`;
  }
  const entry = data[0];
  const lines = [`${entry.word ?? word}:`];
  for (const meaning of (entry.meanings ?? []).slice(0, 3)) {
    for (const def of (meaning.definitions ?? []).slice(0, 2)) {
      if (def.definition) lines.push(`- (${meaning.partOfSpeech ?? 'unknown'}) ${def.definition}`);
    }
  }
  if (lines.length === 1) return `No definitions found for "${word}".`;
  return lines.join('\n').slice(0, 2000);
}

async function ref_runWordRelated(args) {
  const word = ref_singleWord(args, 'word_related', 'happy');
  const [synData, relData] = await Promise.all([
    ref_fetchJson(`https://api.datamuse.com/words?rel_syn=${encodeURIComponent(word)}`, 'Datamuse'),
    ref_fetchJson(`https://api.datamuse.com/words?ml=${encodeURIComponent(word)}`, 'Datamuse'),
  ]);
  const synonyms = ref_wordList(synData, 10);
  const related = ref_wordList(relData, 10);
  if (synonyms.length === 0 && related.length === 0) {
    return `No synonyms or related words found for "${word}".`;
  }
  const lines = [`Words related to "${word}":`];
  if (synonyms.length) lines.push(`Synonyms: ${synonyms.join(', ')}.`);
  if (related.length) lines.push(`Related: ${related.join(', ')}.`);
  return lines.join('\n');
}

async function ref_runCountries(args) {
  const name = args.trim();
  if (!name) throw new Error('countries needs a country name, e.g. "France"');
  const data = await ref_fetchJson(
    'https://api.worldbank.org/v2/country/?format=json&per_page=300',
    'World Bank',
  );
  const list = (Array.isArray(data) && Array.isArray(data[1]) ? data[1] : []);
  const q = name.toLowerCase();
  const hit =
    list.find((c) => typeof c.name === 'string' && c.name.toLowerCase() === q) ??
    list.find((c) => c.iso2Code?.toLowerCase() === q || c.id?.toLowerCase() === q) ??
    list.find((c) => typeof c.name === 'string' && c.name.toLowerCase().includes(q));
  if (!hit || !hit.name) return `Could not find a country called "${name}".`;
  let population = null;
  if (hit.id) {
    try {
      const popData = await ref_fetchJson(
        `https://api.worldbank.org/v2/country/${hit.id}/indicator/SP.POP.TOTL?format=json&date=2024&per_page=1`,
        'World Bank',
      );
      const rows = Array.isArray(popData) && Array.isArray(popData[1]) ? popData[1] : [];
      const value = rows[0]?.value;
      if (typeof value === 'number') population = value;
    } catch {
      population = null;
    }
  }
  const lines = [`${hit.name}:`];
  if (hit.capitalCity) lines.push(`Capital: ${hit.capitalCity}.`);
  if (hit.region?.value) lines.push(`Region: ${hit.region.value}.`);
  if (hit.incomeLevel?.value) lines.push(`Income level: ${hit.incomeLevel.value}.`);
  if (population !== null) lines.push(`Population (2024): ${ref_formatInt(population)}.`);
  if (hit.latitude && hit.longitude) lines.push(`Coordinates: ${hit.latitude}, ${hit.longitude}.`);
  return lines.join('\n');
}

const REF_MAJOR_CURRENCIES = ['EUR', 'GBP', 'JPY', 'CAD', 'AUD', 'CHF', 'CNY', 'INR', 'MXN', 'BRL'];

async function ref_runExchangeRates(args) {
  const code = args.trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(code)) {
    throw new Error('exchange_rates needs a 3-letter currency code, e.g. "USD"');
  }
  const data = await ref_fetchJson(
    `https://api.frankfurter.app/latest?from=${code}`,
    'Frankfurter',
  );
  const rates = data.rates ?? {};
  const lines = [`Exchange rates for 1 ${code}${data.date ? ` (${data.date})` : ''}:`];
  for (const cur of REF_MAJOR_CURRENCIES) {
    if (typeof rates[cur] === 'number') lines.push(`1 ${code} = ${rates[cur]} ${cur}`);
  }
  if (lines.length === 1) return `No exchange rates found for "${code}". Check the currency code, e.g. "USD".`;
  return lines.join('\n');
}

async function ref_runCurrencyConvert(args) {
  const m = args.trim().match(/^([\d.]+)\s+([A-Za-z]{3})\s+to\s+([A-Za-z]{3})$/i);
  if (!m) {
    throw new Error('currency_convert needs an amount and two currency codes, e.g. "100 USD to EUR"');
  }
  const amount = Number(m[1]);
  const from = m[2].toUpperCase();
  const to = m[3].toUpperCase();
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('currency_convert needs a positive amount, e.g. "100 USD to EUR"');
  }
  const data = await ref_fetchJson(
    `https://api.frankfurter.app/latest?amount=${amount}&from=${from}&to=${to}`,
    'Frankfurter',
  );
  const converted = data.rates?.[to];
  if (typeof converted !== 'number') {
    return `Could not convert ${amount} ${from} to ${to}. Check the currency codes, e.g. "100 USD to EUR".`;
  }
  const rounded = Math.round(converted * 100) / 100;
  return `${amount} ${from} = ${rounded} ${to}${data.date ? ` (rate on ${data.date})` : ''}.`;
}

async function ref_runHolidays(args) {
  const m = args.trim().match(/^(\d{4})\s+([A-Za-z]{2})$/);
  if (!m) {
    throw new Error('holidays needs a year and a 2-letter country code, e.g. "2026 US"');
  }
  const year = m[1];
  const code = m[2].toUpperCase();
  const data = await ref_fetchJson(
    `https://date.nager.at/api/v3/publicholidays/${year}/${code}`,
    'Nager Date',
  );
  if (!Array.isArray(data) || data.length === 0) {
    return `No public holidays found for ${code} in ${year}.`;
  }
  const lines = [`Public holidays in ${code}, ${year}:`];
  for (const h of data) {
    if (h.date && h.name) lines.push(`${h.date} — ${h.name}`);
  }
  return lines.join('\n').slice(0, 2000);
}

async function ref_runWorldTime(args) {
  const zone = args.trim();
  if (!zone || !/^[A-Za-z0-9/_+-]+$/.test(zone)) {
    throw new Error('world_time needs a timezone name, e.g. "America/Denver"');
  }
  const data = await ref_fetchJson(
    `https://timeapi.io/api/time/current/zone?timeZone=${encodeURIComponent(zone)}`,
    'TimeAPI',
  );
  if (
    typeof data.year !== 'number' ||
    typeof data.month !== 'number' ||
    typeof data.day !== 'number' ||
    typeof data.hour !== 'number' ||
    typeof data.minute !== 'number'
  ) {
    return `Could not get the time for timezone "${zone}". Check the name, e.g. "America/Denver".`;
  }
  const localMs = Date.UTC(data.year, data.month - 1, data.day, data.hour, data.minute, data.seconds ?? 0);
  const offsetMin = Math.round((localMs - Date.now()) / 60000 / 15) * 15;
  const sign = offsetMin < 0 ? '-' : '+';
  const absMin = Math.abs(offsetMin);
  const offset = `UTC${sign}${String(Math.floor(absMin / 60)).padStart(2, '0')}:${String(absMin % 60).padStart(2, '0')}`;
  const hh = String(data.hour).padStart(2, '0');
  const mm = String(data.minute).padStart(2, '0');
  const lines = [
    `Local time in ${data.timeZone ?? zone}: ${data.year}-${String(data.month).padStart(2, '0')}-${String(data.day).padStart(2, '0')} ${hh}:${mm}${data.dayOfWeek ? ` (${data.dayOfWeek})` : ''}.`,
    `UTC offset: ${offset}.`,
    `Day ${ref_dayOfYear(data.year, data.month, data.day)} of ${data.year}.`,
  ];
  if (typeof data.dstActive === 'boolean') {
    lines.push(`Daylight saving time: ${data.dstActive ? 'active' : 'not active'}.`);
  }
  return lines.join('\n');
}

async function ref_runSunriseSunset(args) {
  const { lat, lng } = ref_parseLatLng(args, 'sunrise_sunset', '39.74,-104.99');
  const data = await ref_fetchJson(
    `https://api.sunrise-sunset.org/json?lat=${lat}&lng=${lng}&formatted=0`,
    'Sunrise-Sunset',
  );
  const r = data.results ?? {};
  if (!r.sunrise || !r.sunset) return `Could not get sunrise and sunset for ${lat},${lng}.`;
  const lines = [`Sun times for ${lat}, ${lng} (UTC):`];
  lines.push(`Sunrise: ${r.sunrise}.`);
  lines.push(`Sunset: ${r.sunset}.`);
  if (r.solar_noon) lines.push(`Solar noon: ${r.solar_noon}.`);
  if (typeof r.day_length === 'number') {
    const hours = Math.floor(r.day_length / 3600);
    const minutes = Math.round((r.day_length % 3600) / 60);
    lines.push(`Day length: ${hours}h ${minutes}m.`);
  }
  return lines.join('\n');
}

async function ref_runIssLocation(_args) {
  const data = await ref_fetchJson(
    'https://api.wheretheiss.at/v1/satellites/25544',
    'Where The ISS At',
  );
  if (typeof data.latitude !== 'number' || typeof data.longitude !== 'number') {
    return 'Could not get the current ISS location.';
  }
  const lines = ['International Space Station right now:'];
  lines.push(`Latitude: ${data.latitude.toFixed(2)}, longitude: ${data.longitude.toFixed(2)}.`);
  if (typeof data.altitude === 'number') lines.push(`Altitude: ${data.altitude.toFixed(1)} km.`);
  if (typeof data.velocity === 'number') {
    lines.push(`Velocity: ${ref_formatInt(Math.round(data.velocity))} km/h.`);
  }
  if (data.visibility) lines.push(`Visibility: ${data.visibility}.`);
  return lines.join('\n');
}

async function ref_runHackerNews(args) {
  const query = args.trim();
  if (!query) throw new Error('hacker_news needs a search query, e.g. "rust"');
  const data = await ref_fetchJson(
    `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(query)}&tags=story&hitsPerPage=5`,
    'Hacker News',
  );
  const hits = (data.hits ?? []).filter((h) => h.title);
  if (hits.length === 0) return `No Hacker News stories found for "${query}".`;
  const lines = [`Top Hacker News stories for "${query}":`];
  hits.slice(0, 5).forEach((h, i) => {
    const link = h.url ?? `https://news.ycombinator.com/item?id=${h.objectID ?? ''}`;
    lines.push(`${i + 1}. ${h.title} (${typeof h.points === 'number' ? `${h.points} points` : 'no points'}) — ${link}`);
  });
  return lines.join('\n').slice(0, 2000);
}

async function ref_runGithubRepo(args) {
  const query = args.trim();
  if (!query) throw new Error('github_repo needs a search query, e.g. "machine learning"');
  let data;
  try {
    data = await ref_fetchJson(
      `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&per_page=5&sort=stars`,
      'GitHub',
    );
  } catch (err) {
    throw new Error(
      `GitHub search failed: ${err instanceof Error ? err.message : 'unknown error'} (unauthenticated GitHub requests are rate-limited)`,
    );
  }
  const items = data.items ?? [];
  if (items.length === 0) return `No GitHub repositories found for "${query}".`;
  const lines = [`Top GitHub repositories for "${query}":`];
  items.slice(0, 5).forEach((r, i) => {
    const stars = typeof r.stargazers_count === 'number' ? ` — ${ref_formatInt(r.stargazers_count)} stars` : '';
    lines.push(`${i + 1}. ${r.full_name ?? 'unknown'}${stars}`);
    if (r.description) lines.push(`   ${r.description}`);
    if (r.html_url) lines.push(`   ${r.html_url}`);
  });
  return lines.join('\n').slice(0, 2000);
}

async function ref_runGithubUser(args) {
  const username = args.trim();
  if (!username || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(username)) {
    throw new Error('github_user needs a GitHub username, e.g. "torvalds"');
  }
  let data;
  try {
    data = await ref_fetchJsonOrNull(`https://api.github.com/users/${encodeURIComponent(username)}`, 'GitHub');
  } catch (err) {
    throw new Error(
      `GitHub user lookup failed: ${err instanceof Error ? err.message : 'unknown error'} (unauthenticated GitHub requests are rate-limited)`,
    );
  }
  if (!data) return `No GitHub user named "${username}" found.`;
  const u = data;
  const lines = [`${u.name ?? u.login ?? username} (@${u.login ?? username}):`];
  if (u.bio) lines.push(u.bio);
  if (typeof u.public_repos === 'number') lines.push(`Public repos: ${u.public_repos}.`);
  if (typeof u.followers === 'number') lines.push(`Followers: ${ref_formatInt(u.followers)}.`);
  if (typeof u.following === 'number') lines.push(`Following: ${ref_formatInt(u.following)}.`);
  if (u.html_url) lines.push(u.html_url);
  return lines.join('\n');
}

async function ref_runCrossref(args) {
  const query = args.trim();
  if (!query) throw new Error('crossref needs a search query, e.g. "memory consolidation"');
  const data = await ref_fetchJson(
    `https://api.crossref.org/works?query=${encodeURIComponent(query)}&rows=5`,
    'Crossref',
  );
  const items = (data.message?.items ?? []).filter((w) => w.title?.[0]);
  if (items.length === 0) return `No scholarly works found for "${query}".`;
  const lines = [`Top scholarly works for "${query}":`];
  items.slice(0, 5).forEach((w, i) => {
    const year =
      w.published?.['date-parts']?.[0]?.[0] ?? w.created?.['date-parts']?.[0]?.[0] ?? 'unknown year';
    const authors = (w.author ?? [])
      .map((a) => [a.given, a.family].filter(Boolean).join(' '))
      .filter(Boolean)
      .slice(0, 3)
      .join(', ');
    lines.push(`${i + 1}. ${w.title?.[0]} (${year})${authors ? ` — ${authors}` : ''}`);
    if (w.DOI) lines.push(`   https://doi.org/${w.DOI}`);
  });
  return lines.join('\n').slice(0, 2000);
}

async function ref_runOpenLibrary(args) {
  const query = args.trim();
  if (!query) throw new Error('open_library needs a search query, e.g. "Dune"');
  const data = await ref_fetchJson(
    `https://openlibrary.org/search.json?q=${encodeURIComponent(query)}&limit=5`,
    'Open Library',
  );
  const docs = (data.docs ?? []).filter((d) => d.title);
  if (docs.length === 0) return `No books found for "${query}".`;
  const lines = [`Top books for "${query}":`];
  docs.slice(0, 5).forEach((b, i) => {
    const authors = (b.author_name ?? []).slice(0, 3).join(', ');
    const year = typeof b.first_publish_year === 'number' ? ` (first published ${b.first_publish_year})` : '';
    lines.push(`${i + 1}. ${b.title}${authors ? ` — ${authors}` : ''}${year}`);
  });
  return lines.join('\n');
}

async function ref_runQuotes(_args) {
  const data = await ref_fetchJson('https://dummyjson.com/quotes/random', 'DummyJSON');
  if (!data.quote) return 'Could not fetch a quote right now.';
  return `"${data.quote}" — ${data.author ?? 'Unknown'}`;
}

async function ref_runTrivia(_args) {
  const data = await ref_fetchJson(
    'https://opentdb.com/api.php?amount=1&type=multiple',
    'Open Trivia Database',
  );
  const item = (data.results ?? [])[0];
  if (!item?.question || !item.correct_answer) return 'Could not fetch a trivia question right now.';
  const lines = [];
  if (item.category) lines.push(`Category: ${ref_decodeHtml(item.category)}`);
  lines.push(`Question: ${ref_decodeHtml(item.question)}`);
  lines.push(`Correct answer: ${ref_decodeHtml(item.correct_answer)}`);
  const wrong = (item.incorrect_answers ?? []).map((a) => ref_decodeHtml(a)).filter(Boolean);
  if (wrong.length) lines.push(`Wrong options: ${wrong.join(', ')}.`);
  return lines.join('\n');
}

async function ref_runChuckNorrisJoke(_args) {
  const data = await ref_fetchJson(
    'https://api.chucknorris.io/jokes/random',
    'Chuck Norris API',
  );
  if (!data.value) return 'Could not fetch a joke right now.';
  return data.value;
}

async function ref_runAdvice(_args) {
  const data = await ref_fetchJson('https://api.adviceslip.com/advice', 'Advice Slip');
  if (!data.slip?.advice) return 'Could not fetch advice right now.';
  return typeof data.slip.id === 'number'
    ? `Advice #${data.slip.id}: ${data.slip.advice}`
    : data.slip.advice;
}

async function ref_runCatFact(_args) {
  const data = await ref_fetchJson('https://catfact.ninja/fact', 'Cat Facts');
  if (!data.fact) return 'Could not fetch a cat fact right now.';
  return data.fact;
}

async function ref_runBored(_args) {
  const data = await ref_fetchJson('https://www.boredapi.com/api/activity', 'Bored API');
  if (!data.activity) return 'Could not fetch an activity right now.';
  const lines = [`Activity: ${data.activity}`];
  if (data.type) lines.push(`Type: ${data.type}.`);
  if (typeof data.participants === 'number') {
    lines.push(`Participants: ${data.participants}.`);
  }
  return lines.join('\n');
}

async function ref_runAgePredict(args) {
  const name = ref_singleWord(args, 'age_predict', 'Michael');
  const data = await ref_fetchJson(
    `https://api.agify.io/?name=${encodeURIComponent(name)}`,
    'Agify',
  );
  if (typeof data.age !== 'number') return `Agify has no age data for the name "${name}".`;
  return `Predicted age for "${name}": ${data.age} years old${typeof data.count === 'number' ? ` (based on ${ref_formatInt(data.count)} records)` : ''}.`;
}

async function ref_runGenderPredict(args) {
  const name = ref_singleWord(args, 'gender_predict', 'Michael');
  const data = await ref_fetchJson(
    `https://api.genderize.io/?name=${encodeURIComponent(name)}`,
    'Genderize',
  );
  if (!data.gender) return `Genderize has no gender data for the name "${name}".`;
  const pct = typeof data.probability === 'number' ? ` (${Math.round(data.probability * 100)}% probability)` : '';
  return `Predicted gender for "${name}": ${data.gender}${pct}${typeof data.count === 'number' ? `, based on ${ref_formatInt(data.count)} records` : ''}.`;
}

async function ref_runNationalityPredict(args) {
  const name = ref_singleWord(args, 'nationality_predict', 'Michael');
  const data = await ref_fetchJson(
    `https://api.nationalize.io/?name=${encodeURIComponent(name)}`,
    'Nationalize',
  );
  const countries = (data.country ?? []).filter(
    (c) => c.country_id && typeof c.probability === 'number',
  );
  if (countries.length === 0) return `Nationalize has no nationality data for the name "${name}".`;
  const lines = [`Predicted nationalities for "${name}":`];
  countries.slice(0, 3).forEach((c, i) => {
    lines.push(`${i + 1}. ${c.country_id} — ${((c.probability ?? 0) * 100).toFixed(1)}%`);
  });
  return lines.join('\n');
}

async function ref_runRandomUser(_args) {
  const data = await ref_fetchJson('https://randomuser.me/api/?results=1', 'Random User');
  const person = (data.results ?? [])[0];
  if (!person) return 'Could not fetch a random user right now.';
  const fullName = [person.name?.first, person.name?.last].filter(Boolean).join(' ');
  const lines = [];
  if (fullName) lines.push(`Name: ${fullName}.`);
  if (person.email) lines.push(`Email: ${person.email}.`);
  if (person.location?.country) lines.push(`Country: ${person.location.country}.`);
  if (typeof person.dob?.age === 'number') lines.push(`Age: ${person.dob.age}.`);
  return lines.length ? lines.join('\n') : 'Could not fetch a random user right now.';
}

async function ref_runCryptoPrice(args) {
  const id = args.trim().toLowerCase();
  if (!id || !/^[a-z0-9][a-z0-9-]*$/.test(id)) {
    throw new Error('crypto_price needs a CoinGecko coin id, e.g. "bitcoin"');
  }
  const data = await ref_fetchJson(
    `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(id)}&vs_currencies=usd`,
    'CoinGecko',
  );
  const price = data[id]?.usd;
  if (typeof price !== 'number') {
    return `No USD price found for coin "${id}". Check the CoinGecko coin id, e.g. "bitcoin".`;
  }
  return `${id}: $${price.toLocaleString('en-US', { maximumFractionDigits: 8 })} USD.`;
}

async function ref_runEarthquakes(_args) {
  const data = await ref_fetchJson(
    'https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson&limit=5&orderby=time',
    'USGS',
  );
  const feats = (data.features ?? []).filter((f) => f.properties?.place);
  if (feats.length === 0) return 'No recent earthquakes reported.';
  const lines = ['Most recent earthquakes:'];
  feats.slice(0, 5).forEach((f, i) => {
    const p = f.properties ?? {};
    const mag = typeof p.mag === 'number' ? `M${p.mag}` : 'unknown magnitude';
    const when =
      typeof p.time === 'number'
        ? ` — ${new Date(p.time).toISOString().slice(0, 16).replace('T', ' ')} UTC`
        : '';
    lines.push(`${i + 1}. ${mag} — ${p.place}${when}.`);
  });
  return lines.join('\n').slice(0, 2000);
}

async function ref_runAirQuality(args) {
  const { lat, lng } = ref_parseLatLng(args, 'air_quality', '39.74,-104.99');
  const data = await ref_fetchJson(
    `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${lat}&longitude=${lng}&current=pm2_5,pm10,us_aqi`,
    'Open-Meteo Air Quality',
  );
  const cur = data.current ?? {};
  if (typeof cur.pm2_5 !== 'number' && typeof cur.us_aqi !== 'number') {
    return `Could not get air quality for ${lat},${lng}.`;
  }
  const lines = [`Air quality at ${lat}, ${lng}${cur.time ? ` (${cur.time})` : ''}:`];
  if (typeof cur.pm2_5 === 'number') lines.push(`PM2.5: ${cur.pm2_5} µg/m³.`);
  if (typeof cur.pm10 === 'number') lines.push(`PM10: ${cur.pm10} µg/m³.`);
  if (typeof cur.us_aqi === 'number') lines.push(`US AQI: ${cur.us_aqi}.`);
  return lines.join('\n');
}

async function ref_runGeocode(args) {
  const place = args.trim();
  if (!place) throw new Error('geocode needs a place name, e.g. "Denver"');
  const data = await ref_fetchJson(
    `https://nominatim.openstreetmap.org/search?format=json&q=${encodeURIComponent(place)}&limit=1`,
    'Nominatim',
  );
  const hit = Array.isArray(data) ? data[0] : undefined;
  if (!hit?.display_name) return `Could not find a place called "${place}".`;
  return `${hit.display_name}\nLatitude: ${hit.lat}, longitude: ${hit.lon}.`;
}

async function ref_runReverseGeocode(args) {
  const { lat, lng } = ref_parseLatLng(args, 'reverse_geocode', '39.74,-104.99');
  const data = await ref_fetchJson(
    `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}`,
    'Nominatim',
  );
  if (!data.display_name) return `No address found for ${lat},${lng}.`;
  return `${data.display_name}\nLatitude: ${lat}, longitude: ${lng}.`;
}

async function ref_runElevation(args) {
  const { lat, lng } = ref_parseLatLng(args, 'elevation', '39.74,-104.99');
  const data = await ref_fetchJson(
    `https://api.open-meteo.com/v1/elevation?latitude=${lat}&longitude=${lng}`,
    'Open-Meteo Elevation',
  );
  const value = Array.isArray(data.elevation) ? data.elevation[0] : undefined;
  if (typeof value !== 'number') return `Could not get the elevation for ${lat},${lng}.`;
  return `Elevation at ${lat}, ${lng}: ${ref_formatInt(Math.round(value))} m.`;
}

async function ref_runDogFact(_args) {
  const data = await ref_fetchJson('https://dogapi.dog/api/v2/facts', 'Dog API');
  const fact = Array.isArray(data.data) ? data.data[0]?.attributes?.body : undefined;
  if (!fact) return 'Could not fetch a dog fact right now.';
  return fact;
}

async function ref_runPoetry(_args) {
  const data = await ref_fetchJson('https://poetrydb.org/random/1', 'PoetryDB');
  const poem = Array.isArray(data) ? data[0] : undefined;
  if (!poem?.title || !Array.isArray(poem.lines)) return 'Could not fetch a poem right now.';
  const lines = [`"${poem.title}" — ${poem.author ?? 'Unknown author'}`];
  lines.push(...poem.lines.slice(0, 14));
  return lines.join('\n').slice(0, 2000);
}

async function ref_runUselessFact(_args) {
  const data = await ref_fetchJson(
    'https://uselessfacts.jsph.pl/api/v2/facts/random',
    'Useless Facts',
  );
  if (!data.text) return 'Could not fetch a fact right now.';
  return data.text;
}

const PORT_TOOL_DEFS_REFERENCE = [
  {
    name: 'dictionary',
    description: 'Look up definitions for an English word.',
    usage: 'a word, e.g. "serendipity"',
    run: ref_runDictionary,
  },
  {
    name: 'word_related',
    description: 'Find synonyms and related words for a word.',
    usage: 'a word, e.g. "happy"',
    run: ref_runWordRelated,
  },
  {
    name: 'countries',
    description: 'Capital, region, income level and population for a country.',
    usage: 'a country name, e.g. "France"',
    run: ref_runCountries,
  },
  {
    name: 'exchange_rates',
    description: 'Current exchange rates for a currency against major currencies.',
    usage: 'a currency code, e.g. "USD"',
    run: ref_runExchangeRates,
  },
  {
    name: 'currency_convert',
    description: 'Convert an amount from one currency to another.',
    usage: 'an amount and two codes, e.g. "100 USD to EUR"',
    run: ref_runCurrencyConvert,
  },
  {
    name: 'holidays',
    description: "List a country's public holidays for a year.",
    usage: 'a year and a country code, e.g. "2026 US"',
    run: ref_runHolidays,
  },
  {
    name: 'world_time',
    description: 'Current local time, UTC offset and day of year for a timezone.',
    usage: 'a timezone, e.g. "America/Denver"',
    run: ref_runWorldTime,
  },
  {
    name: 'sunrise_sunset',
    description: 'Sunrise, sunset, solar noon and day length for coordinates.',
    usage: 'latitude and longitude, e.g. "39.74,-104.99"',
    run: ref_runSunriseSunset,
  },
  {
    name: 'iss_location',
    description: 'Where the International Space Station is right now.',
    usage: 'no arguments needed',
    run: ref_runIssLocation,
  },
  {
    name: 'hacker_news',
    description: 'Search Hacker News stories by keyword.',
    usage: 'a search query, e.g. "rust"',
    run: ref_runHackerNews,
  },
  {
    name: 'github_repo',
    description: 'Search GitHub repositories by keyword, most starred first.',
    usage: 'a search query, e.g. "machine learning"',
    run: ref_runGithubRepo,
  },
  {
    name: 'github_user',
    description: 'Look up a GitHub user profile.',
    usage: 'a GitHub username, e.g. "torvalds"',
    run: ref_runGithubUser,
  },
  {
    name: 'crossref',
    description: 'Search scholarly works by keyword.',
    usage: 'a search query, e.g. "memory consolidation"',
    run: ref_runCrossref,
  },
  {
    name: 'open_library',
    description: 'Search books by title, author or keyword.',
    usage: 'a search query, e.g. "Dune"',
    run: ref_runOpenLibrary,
  },
  {
    name: 'quotes',
    description: 'Get a random inspirational quote.',
    usage: 'no arguments needed',
    run: ref_runQuotes,
  },
  {
    name: 'trivia',
    description: 'Get a random multiple-choice trivia question with its answer.',
    usage: 'no arguments needed',
    run: ref_runTrivia,
  },
  {
    name: 'chuck_norris_joke',
    description: 'Get a random Chuck Norris joke.',
    usage: 'no arguments needed',
    run: ref_runChuckNorrisJoke,
  },
  {
    name: 'advice',
    description: 'Get a random piece of life advice.',
    usage: 'no arguments needed',
    run: ref_runAdvice,
  },
  {
    name: 'cat_fact',
    description: 'Get a random fact about cats.',
    usage: 'no arguments needed',
    run: ref_runCatFact,
  },
  {
    name: 'bored',
    description: 'Get a random activity idea for when you are bored.',
    usage: 'no arguments needed',
    run: ref_runBored,
  },
  {
    name: 'age_predict',
    description: 'Predict an age from a first name.',
    usage: 'a first name, e.g. "Michael"',
    run: ref_runAgePredict,
  },
  {
    name: 'gender_predict',
    description: 'Predict a gender from a first name.',
    usage: 'a first name, e.g. "Michael"',
    run: ref_runGenderPredict,
  },
  {
    name: 'nationality_predict',
    description: 'Predict likely nationalities from a first name.',
    usage: 'a first name, e.g. "Michael"',
    run: ref_runNationalityPredict,
  },
  {
    name: 'random_user',
    description: 'Get a random person with name, email, country and age.',
    usage: 'no arguments needed',
    run: ref_runRandomUser,
  },
  {
    name: 'crypto_price',
    description: 'Current USD price for a cryptocurrency.',
    usage: 'a CoinGecko coin id, e.g. "bitcoin"',
    run: ref_runCryptoPrice,
  },
  {
    name: 'earthquakes',
    description: 'The most recent earthquakes worldwide.',
    usage: 'no arguments needed',
    run: ref_runEarthquakes,
  },
  {
    name: 'air_quality',
    description: 'Current PM2.5, PM10 and US AQI for coordinates.',
    usage: 'latitude and longitude, e.g. "39.74,-104.99"',
    run: ref_runAirQuality,
  },
  {
    name: 'geocode',
    description: 'Find the coordinates of a place name.',
    usage: 'a place name, e.g. "Denver"',
    run: ref_runGeocode,
  },
  {
    name: 'reverse_geocode',
    description: 'Find the address for a pair of coordinates.',
    usage: 'latitude and longitude, e.g. "39.74,-104.99"',
    run: ref_runReverseGeocode,
  },
  {
    name: 'elevation',
    description: 'Ground elevation in metres for coordinates.',
    usage: 'latitude and longitude, e.g. "39.74,-104.99"',
    run: ref_runElevation,
  },
  {
    name: 'dog_fact',
    description: 'Get a random fact about dogs.',
    usage: 'no arguments needed',
    run: ref_runDogFact,
  },
  {
    name: 'poetry',
    description: 'Get a random poem with its title and author.',
    usage: 'no arguments needed',
    run: ref_runPoetry,
  },
  {
    name: 'useless_fact',
    description: 'Get a random useless fact.',
    usage: 'no arguments needed',
    run: ref_runUselessFact,
  },
];

/* ===========================================================================
 * Text tools — ported from src/lib/tools.ts (plain JavaScript, no TS imports).
 * Local computation, no network. Word/character counts, case conversion,
 * encoding, line wrangling, and small random generators.
 * Merged into agent.mjs TOOL_DEFS as PORT_TOOL_DEFS_TEXT (export stripped
 * on merge). fetchWithTimeout is the agent's own helper — not redefined here.
 * ========================================================================= */

/** Cap long echoed output the way the Wikipedia tool caps its extract. */
function txt_cap(text, limit = 2000) {
  return text.length > limit ? `${text.slice(0, limit)}\n… (output truncated)` : text;
}

function txt_requireText(args, tool, example) {
  const text = args.trim();
  if (!text) throw new Error(`${tool} needs text, e.g. ${example}`);
  return text;
}

/** Word count: split on any run of whitespace. */
function txt_countWords(text) {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

/** Split args on commas into trimmed, non-empty items. */
function txt_splitItems(args, tool, example) {
  const items = args
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (!items.length) throw new Error(`${tool} needs a comma-separated list, e.g. ${example}`);
  return items;
}

/**
 * Random bytes from crypto.getRandomValues when the environment provides it
 * (browsers and Node 19+). Falls back to Math.random only when crypto is
 * unavailable — weaker randomness, so crypto is preferred whenever present.
 */
function txt_randomBytes(count) {
  const out = new Uint8Array(count);
  const maybeCrypto = globalThis.crypto;
  if (maybeCrypto && typeof maybeCrypto.getRandomValues === 'function') {
    maybeCrypto.getRandomValues(out);
    return out;
  }
  for (let i = 0; i < count; i++) out[i] = Math.floor(Math.random() * 256);
  return out;
}

/** A random integer in [0, max) from four random bytes. */
function txt_randomInt(max) {
  const b = txt_randomBytes(4);
  const n = (b[0] * 2 ** 24 + b[1] * 2 ** 16 + b[2] * 2 ** 8 + b[3]) >>> 0;
  return n % max;
}

/** In-place Fisher-Yates shuffle driven by txt_randomInt. */
function txt_shuffleInPlace(items) {
  for (let i = items.length - 1; i > 0; i--) {
    const j = txt_randomInt(i + 1);
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

/* --- Base64: small pure-JS lookup-table implementation (no btoa, no Buffer),
 * so it works identically in browsers and in Node. Handles full UTF-8 via
 * TextEncoder / TextDecoder, which exist in both. --- */

const txt_B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function txt_base64EncodeText(text) {
  const bytes = new TextEncoder().encode(text);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += txt_B64_ALPHABET[b0 >> 2];
    out += txt_B64_ALPHABET[((b0 & 0x03) << 4) | (b1 >> 4)];
    out += i + 1 < bytes.length ? txt_B64_ALPHABET[((b1 & 0x0f) << 2) | (b2 >> 6)] : '=';
    out += i + 2 < bytes.length ? txt_B64_ALPHABET[b2 & 0x3f] : '=';
  }
  return out;
}

function txt_base64DecodeText(input) {
  const clean = input.replace(/\s+/g, '');
  const example = 'e.g. "aGVsbG8gd29ybGQ="';
  if (!clean) throw new Error(`base64_decode needs base64 text, ${example}`);
  if (clean.length % 4 !== 0) {
    throw new Error(`base64_decode got invalid base64: length must be a multiple of 4, ${example}`);
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean) || clean.slice(0, -2).includes('=')) {
    throw new Error(`base64_decode got invalid base64 characters, ${example}`);
  }
  const bytes = [];
  for (let i = 0; i < clean.length; i += 4) {
    const n0 = txt_B64_ALPHABET.indexOf(clean[i]);
    const n1 = txt_B64_ALPHABET.indexOf(clean[i + 1]);
    const n2 = clean[i + 2] === '=' ? 0 : txt_B64_ALPHABET.indexOf(clean[i + 2]);
    const n3 = clean[i + 3] === '=' ? 0 : txt_B64_ALPHABET.indexOf(clean[i + 3]);
    bytes.push((n0 << 2) | (n1 >> 4));
    if (clean[i + 2] !== '=') bytes.push(((n1 & 0x0f) << 4) | (n2 >> 2));
    if (clean[i + 3] !== '=') bytes.push(((n2 & 0x03) << 6) | n3);
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** Title case: first letter of every word uppercased, the rest lowercased. */
function txt_toTitleCase(text) {
  return text
    .toLowerCase()
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

/** Sentence case: lowercase everything, then capitalize each sentence start. */
function txt_toSentenceCase(text) {
  const lowered = text.toLowerCase();
  return lowered.replace(/(^\s*[a-z]|[.!?]\s+[a-z])/g, (match) => match.toUpperCase());
}

const txt_LOREM_PARAGRAPHS = [
  'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat. Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur. Excepteur sint occaecat cupidatat non proident, sunt in culpa qui officia deserunt mollit anim id est laborum.',
  'Sed ut perspiciatis unde omnis iste natus error sit voluptatem accusantium doloremque laudantium, totam rem aperiam, eaque ipsa quae ab illo inventore veritatis et quasi architecto beatae vitae dicta sunt explicabo. Nemo enim ipsam voluptatem quia voluptas sit aspernatur aut odit aut fugit, sed quia consequuntur magni dolores eos qui ratione voluptatem sequi nesciunt. Neque porro quisquam est, qui dolorem ipsum quia dolor sit amet, consectetur, adipisci velit, sed quia non numquam eius modi tempora incidunt ut labore et dolore magnam aliquam quaerat voluptatem. Ut enim ad minima veniam, quis nostrum exercitationem ullam corporis suscipit laboriosam, nisi ut aliquid ex ea commodi consequatur? Quis autem vel eum iure reprehenderit qui in ea voluptate velit esse quam nihil molestiae consequatur, vel illum qui dolorem eum fugiat quo voluptas nulla pariatur?',
  'At vero eos et accusamus et iusto odio dignissimos ducimus qui blanditiis praesentium voluptatum deleniti atque corrupti quos dolores et quas molestias excepturi sint occaecati cupiditate non provident, similique sunt in culpa qui officia deserunt mollitia animi, id est laborum et dolorum fuga. Et harum quidem rerum facilis est et expedita distinctio. Nam libero tempore, cum soluta nobis est eligendi optio cumque nihil impedit quo minus id quod maxime placeat facere possimus, omnis voluptas assumenda est, omnis dolor repellendus. Temporibus autem quibusdam et aut officiis debitis aut rerum necessitatibus saepe eveniet ut et voluptates repudiandae sint et molestiae non recusandae. Itaque earum rerum hic tenetur a sapiente delectus, ut aut reiciendis voluptatibus maiores alias consequatur aut perferendis doloribus asperiores repellat.',
  'Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur. Excepteur sint occaecat cupidatat non proident, sunt in culpa qui officia deserunt mollit anim id est laborum. Sed ut perspiciatis unde omnis iste natus error sit voluptatem accusantium doloremque laudantium, totam rem aperiam, eaque ipsa quae ab illo inventore veritatis et quasi architecto beatae vitae dicta sunt explicabo. Nemo enim ipsam voluptatem quia voluptas sit aspernatur aut odit aut fugit, sed quia consequuntur magni dolores eos qui ratione voluptatem sequi nesciunt.',
];

const txt_PASSWORD_LETTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const txt_PASSWORD_DIGITS = '0123456789';
const txt_PASSWORD_SYMBOLS = '!@#$%^&*+-=[]{};:,.<>?';

function txt_pickFrom(chars) {
  return chars[txt_randomInt(chars.length)];
}

async function runWordCount(args) {
  const text = txt_requireText(args, 'word_count', '"The quick brown fox"');
  const words = txt_countWords(text);
  const lines = text.split('\n').length;
  return `${words} word${words === 1 ? '' : 's'}, ${text.length} characters, ${lines} line${lines === 1 ? '' : 's'}.`;
}

async function runCharCount(args) {
  const text = txt_requireText(args, 'char_count', '"hello world"');
  const withoutSpaces = text.replace(/\s+/g, '').length;
  return `${text.length} characters with spaces, ${withoutSpaces} characters without spaces.`;
}

async function runCaseConvert(args) {
  const raw = args.trim();
  const match = raw.match(/^([A-Za-z]+)\s*:\s*([\s\S]+)$/);
  if (!match) {
    throw new Error(
      'case_convert needs a mode and text, e.g. "upper: hello world" (modes: upper, lower, title, sentence)',
    );
  }
  const mode = match[1].toLowerCase();
  const text = match[2].trim();
  if (!text) throw new Error('case_convert needs text after the mode, e.g. "upper: hello world"');
  switch (mode) {
    case 'upper':
      return txt_cap(text.toUpperCase());
    case 'lower':
      return txt_cap(text.toLowerCase());
    case 'title':
      return txt_cap(txt_toTitleCase(text));
    case 'sentence':
      return txt_cap(txt_toSentenceCase(text));
    default:
      throw new Error(
        `case_convert got unknown mode "${mode}" — use upper, lower, title, or sentence, e.g. "title: hello world"`,
      );
  }
}

async function runSlugify(args) {
  const text = txt_requireText(args, 'slugify', '"Hello, World! How are you?"');
  const slug = text
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!slug) {
    throw new Error('slugify needs text with letters or numbers, e.g. "Hello, World!"');
  }
  return slug;
}

async function runReverseText(args) {
  const text = txt_requireText(args, 'reverse_text', '"hello"');
  return txt_cap([...text].reverse().join(''));
}

async function runBase64Encode(args) {
  const text = txt_requireText(args, 'base64_encode', '"hello world"');
  return txt_cap(txt_base64EncodeText(text));
}

async function runBase64Decode(args) {
  const text = txt_requireText(args, 'base64_decode', '"aGVsbG8gd29ybGQ="');
  return txt_cap(txt_base64DecodeText(text));
}

async function runUrlEncode(args) {
  const text = txt_requireText(args, 'url_encode', '"hello world & friends"');
  return txt_cap(encodeURIComponent(text));
}

async function runUrlDecode(args) {
  const text = txt_requireText(args, 'url_decode', '"hello%20world%20%26%20friends"');
  try {
    return txt_cap(decodeURIComponent(text));
  } catch {
    throw new Error('url_decode got malformed encoded text, e.g. "hello%20world"');
  }
}

async function runRot13(args) {
  const text = txt_requireText(args, 'rot13', '"hello world"');
  const converted = text.replace(/[A-Za-z]/g, (ch) => {
    const base = ch <= 'Z' ? 65 : 97;
    return String.fromCharCode(((ch.charCodeAt(0) - base + 13) % 26) + base);
  });
  return txt_cap(converted);
}

async function runSortLines(args) {
  const text = txt_requireText(args, 'sort_lines', '"banana\\napple\\ncherry"');
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (!lines.length) throw new Error('sort_lines needs at least one non-empty line, e.g. "banana\\napple"');
  return txt_cap([...lines].sort((a, b) => a.localeCompare(b)).join('\n'));
}

async function runDedupeLines(args) {
  const text = txt_requireText(args, 'dedupe_lines', '"apple\\nbanana\\napple"');
  const seen = new Set();
  const kept = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    kept.push(trimmed);
  }
  if (!kept.length) throw new Error('dedupe_lines needs at least one non-empty line, e.g. "apple\\nbanana\\napple"');
  return txt_cap(kept.join('\n'));
}

async function runReadingTime(args) {
  const text = txt_requireText(args, 'reading_time', '"The quick brown fox jumps over the lazy dog."');
  const words = txt_countWords(text);
  const minutes = words / 200;
  const shown = minutes < 1 ? 'less than 1 minute' : `about ${minutes.toFixed(1)} minute${minutes < 1.5 ? '' : 's'}`;
  return `${words} word${words === 1 ? '' : 's'} — ${shown} to read (at 200 words per minute).`;
}

async function runLoremIpsum(args) {
  const raw = args.trim();
  const count = raw === '' ? 1 : Number(raw);
  if (!Number.isInteger(count) || count < 1 || count > 10) {
    throw new Error('lorem_ipsum needs a paragraph count from 1 to 10, e.g. "2"');
  }
  const paragraphs = [];
  for (let i = 0; i < count; i++) {
    paragraphs.push(txt_LOREM_PARAGRAPHS[i % txt_LOREM_PARAGRAPHS.length]);
  }
  return txt_cap(paragraphs.join('\n\n'));
}

async function runRandomPassword(args) {
  const raw = args.trim();
  const length = raw === '' ? 16 : Number(raw);
  if (!Number.isInteger(length) || length < 4 || length > 128) {
    throw new Error('random_password needs a length from 4 to 128, e.g. "16"');
  }
  const all = txt_PASSWORD_LETTERS + txt_PASSWORD_DIGITS + txt_PASSWORD_SYMBOLS;
  const chars = [
    txt_pickFrom(txt_PASSWORD_LETTERS),
    txt_pickFrom(txt_PASSWORD_DIGITS),
    txt_pickFrom(txt_PASSWORD_SYMBOLS),
  ];
  for (let i = chars.length; i < length; i++) chars.push(txt_pickFrom(all));
  return txt_shuffleInPlace(chars).join('');
}

async function runUuidGenerate(_args) {
  const bytes = txt_randomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10xx
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function runRandomChoice(args) {
  const options = txt_splitItems(args, 'random_choice', '"pizza, tacos, sushi"');
  return options[txt_randomInt(options.length)];
}

async function runShuffleList(args) {
  const items = txt_splitItems(args, 'shuffle_list', '"red, green, blue"');
  if (items.length < 2) {
    throw new Error('shuffle_list needs at least two items, e.g. "red, green, blue"');
  }
  return txt_shuffleInPlace([...items]).join(', ');
}

const PORT_TOOL_DEFS_TEXT = [
  {
    name: 'word_count',
    description: 'Count the words, characters, and lines in a piece of text.',
    usage: 'text, e.g. "The quick brown fox"',
    run: runWordCount,
  },
  {
    name: 'char_count',
    description: 'Count characters with and without spaces.',
    usage: 'text, e.g. "hello world"',
    run: runCharCount,
  },
  {
    name: 'case_convert',
    description: 'Convert text to upper, lower, title, or sentence case.',
    usage: 'a mode and text, e.g. "upper: hello world"',
    run: runCaseConvert,
  },
  {
    name: 'slugify',
    description: 'Turn text into a URL-friendly slug (lowercase, hyphens).',
    usage: 'text, e.g. "Hello, World! How are you?"',
    run: runSlugify,
  },
  {
    name: 'reverse_text',
    description: 'Reverse a piece of text character by character.',
    usage: 'text, e.g. "hello"',
    run: runReverseText,
  },
  {
    name: 'base64_encode',
    description: 'Encode text as base64.',
    usage: 'text, e.g. "hello world"',
    run: runBase64Encode,
  },
  {
    name: 'base64_decode',
    description: 'Decode base64 text back to plain text.',
    usage: 'base64 text, e.g. "aGVsbG8gd29ybGQ="',
    run: runBase64Decode,
  },
  {
    name: 'url_encode',
    description: 'Percent-encode text for use in a URL.',
    usage: 'text, e.g. "hello world & friends"',
    run: runUrlEncode,
  },
  {
    name: 'url_decode',
    description: 'Decode percent-encoded URL text back to plain text.',
    usage: 'encoded text, e.g. "hello%20world%20%26%20friends"',
    run: runUrlDecode,
  },
  {
    name: 'rot13',
    description: 'Apply the ROT13 letter rotation to text.',
    usage: 'text, e.g. "hello world"',
    run: runRot13,
  },
  {
    name: 'sort_lines',
    description: 'Sort the lines of a multi-line text alphabetically.',
    usage: 'multi-line text, e.g. "banana\\napple\\ncherry"',
    run: runSortLines,
  },
  {
    name: 'dedupe_lines',
    description: 'Remove duplicate lines, keeping the first occurrence and order.',
    usage: 'multi-line text, e.g. "apple\\nbanana\\napple"',
    run: runDedupeLines,
  },
  {
    name: 'reading_time',
    description: 'Estimate how long a text takes to read at 200 words per minute.',
    usage: 'text, e.g. "The quick brown fox jumps over the lazy dog."',
    run: runReadingTime,
  },
  {
    name: 'lorem_ipsum',
    description: 'Generate paragraphs of classic lorem ipsum text.',
    usage: 'a paragraph count, e.g. "2"',
    run: runLoremIpsum,
  },
  {
    name: 'random_password',
    description: 'Generate a random password from letters, digits, and symbols.',
    usage: 'a length from 4 to 128, e.g. "16" (defaults to 16)',
    run: runRandomPassword,
  },
  {
    name: 'uuid_generate',
    description: 'Generate a random version 4 UUID.',
    usage: 'no arguments needed',
    run: runUuidGenerate,
  },
  {
    name: 'random_choice',
    description: 'Pick one option at random from a comma-separated list.',
    usage: 'comma-separated options, e.g. "pizza, tacos, sushi"',
    run: runRandomChoice,
  },
  {
    name: 'shuffle_list',
    description: 'Shuffle a comma-separated list into a random order.',
    usage: 'comma-separated items, e.g. "red, green, blue"',
    run: runShuffleList,
  },
];

/* ---------------------------------------------------------------------------
 * Math + conversions — local computation, no network.
 * Percentages, money math, unit conversion, number theory and statistics,
 * all computed with real formulas. No eval(), no dependencies.
 *
 * Ported from teamz-tools-batches/math.ts to plain JavaScript for the
 * server agent (agent.mjs). Tool names, descriptions, usages, error
 * messages and output strings copied verbatim from the TypeScript batch.
 * ------------------------------------------------------------------------- */

/** Format a number: integers as-is, otherwise rounded to 10 decimal places. */
function math_fmt(n) {
  if (Number.isInteger(n)) return String(n);
  return String(Math.round(n * 1e10) / 1e10);
}

/** Format a number rounded to 6 decimal places, trailing zeros dropped. */
function math_fmt6(n) {
  return String(Math.round(n * 1e6) / 1e6);
}

/** Format a number as US dollars with two decimals. */
function math_money(n) {
  return (
    '$' +
    n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  );
}

/** Parse a numeric token, throwing a helpful error when it is not a number. */
function math_num(token, tool, what) {
  const n = Number(token);
  if (token === '' || !Number.isFinite(n)) {
    throw new Error(`${tool} needs a number for ${what}, e.g. "${token}" is not a number`);
  }
  return n;
}

/** Split args on whitespace and require exactly the given count of parts. */
function math_parts(args, tool, expected, example) {
  const parts = args.trim().split(/\s+/).filter(Boolean);
  if (parts.length !== expected) {
    throw new Error(`${tool} expects ${expected} value(s), e.g. "${example}"`);
  }
  return parts;
}

const MATH_PERCENT_OF = /^(\S+)%\s+of\s+(\S+)$/i;
const MATH_PERCENT_AS = /^(\S+)\s+of\s+(\S+)\s+as\s+percent$/i;

async function math_runPercentage(args) {
  const text = args.trim();
  let m = MATH_PERCENT_OF.exec(text);
  if (m) {
    const pct = math_num(m[1], 'percentage', 'the percent');
    const base = math_num(m[2], 'percentage', 'the base value');
    return `${math_fmt(pct)}% of ${math_fmt(base)} = ${math_fmt((pct / 100) * base)}`;
  }
  m = MATH_PERCENT_AS.exec(text);
  if (m) {
    const part = math_num(m[1], 'percentage', 'the part');
    const whole = math_num(m[2], 'percentage', 'the whole');
    if (whole === 0) throw new Error('percentage cannot divide by zero: the whole must not be 0');
    return `${math_fmt(part)} of ${math_fmt(whole)} as percent = ${math_fmt((part / whole) * 100)}%`;
  }
  throw new Error(
    'percentage expects "20% of 150" or "30 of 200 as percent"',
  );
}

async function math_runTipCalculator(args) {
  const text = args.trim();
  if (!text) throw new Error('tip_calculator needs a bill and a tip percent, e.g. "60 20"');
  const parts = text.split(/\s+/);
  if (parts.length < 2 || parts.length > 3) {
    throw new Error('tip_calculator needs "bill tip-percent" or "bill tip-percent people", e.g. "60 20 3"');
  }
  const bill = math_num(parts[0], 'tip_calculator', 'the bill');
  const pct = math_num(parts[1], 'tip_calculator', 'the tip percent');
  if (bill < 0) throw new Error('tip_calculator needs a bill of 0 or more, e.g. "60 20"');
  if (pct < 0) throw new Error('tip_calculator needs a tip percent of 0 or more, e.g. "60 20"');
  let people = 1;
  if (parts.length === 3) {
    people = math_num(parts[2], 'tip_calculator', 'the number of people');
    if (!Number.isInteger(people) || people < 1) {
      throw new Error('tip_calculator needs a whole number of people of 1 or more, e.g. "60 20 3"');
    }
  }
  const tip = (bill * pct) / 100;
  const total = bill + tip;
  let out =
    `Bill ${math_money(bill)}, tip ${math_fmt(pct)}%: ` +
    `tip ${math_money(tip)}, total ${math_money(total)}`;
  if (people > 1) out += `, ${people} people: ${math_money(total / people)} each`;
  return out;
}

async function math_runLoanPayment(args) {
  const parts = math_parts(args, 'loan_payment', 3, '200000 6.5 30');
  const principal = math_num(parts[0], 'loan_payment', 'the principal');
  const annualRate = math_num(parts[1], 'loan_payment', 'the annual rate percent');
  const years = math_num(parts[2], 'loan_payment', 'the term in years');
  if (principal <= 0) throw new Error('loan_payment needs a principal above 0, e.g. "200000 6.5 30"');
  if (annualRate < 0) throw new Error('loan_payment needs an annual rate of 0 or more, e.g. "200000 6.5 30"');
  if (years <= 0) throw new Error('loan_payment needs a term above 0 years, e.g. "200000 6.5 30"');
  const n = Math.round(years * 12);
  const i = annualRate / 100 / 12;
  const monthly = i === 0 ? principal / n : (principal * i) / (1 - Math.pow(1 + i, -n));
  return (
    `Loan ${math_money(principal)} at ${math_fmt(annualRate)}% annual for ${math_fmt(years)} years: ` +
    `monthly payment ${math_money(monthly)} (${n} payments)`
  );
}

async function math_runCompoundInterest(args) {
  const parts = math_parts(args, 'compound_interest', 3, '1000 5 10');
  const principal = math_num(parts[0], 'compound_interest', 'the principal');
  const annualRate = math_num(parts[1], 'compound_interest', 'the annual rate percent');
  const years = math_num(parts[2], 'compound_interest', 'the years');
  if (principal < 0) throw new Error('compound_interest needs a principal of 0 or more, e.g. "1000 5 10"');
  if (annualRate < 0) throw new Error('compound_interest needs an annual rate of 0 or more, e.g. "1000 5 10"');
  if (years < 0) throw new Error('compound_interest needs years of 0 or more, e.g. "1000 5 10"');
  const finalAmount = principal * Math.pow(1 + annualRate / 100, years);
  const interest = finalAmount - principal;
  return (
    `${math_money(principal)} at ${math_fmt(annualRate)}% compounded annually for ${math_fmt(years)} years: ` +
    `final amount ${math_money(finalAmount)}, interest earned ${math_money(interest)}`
  );
}

async function math_runBmi(args) {
  const parts = math_parts(args, 'bmi', 2, '70 1.75');
  const kg = math_num(parts[0], 'bmi', 'the weight in kg');
  const metres = math_num(parts[1], 'bmi', 'the height in metres');
  if (kg <= 0) throw new Error('bmi needs a weight above 0 kg, e.g. "70 1.75"');
  if (metres <= 0) throw new Error('bmi needs a height above 0 metres, e.g. "70 1.75"');
  const bmi = kg / (metres * metres);
  const category =
    bmi < 18.5 ? 'underweight' : bmi < 25 ? 'normal' : bmi < 30 ? 'overweight' : 'obese';
  return `BMI ${math_fmt(Math.round(bmi * 100) / 100)} (${category}) for ${math_fmt(kg)} kg at ${math_fmt(metres)} m`;
}

/**
 * Parse "value from-unit to to-unit" and convert through a base unit.
 * `table` maps a lowercase unit to its size in base units.
 */
function math_linearConvert(args, tool, table, example) {
  const m = /^(\S+)\s+(\S+)\s+to\s+(\S+)$/i.exec(args.trim());
  if (!m) {
    throw new Error(`${tool} expects a value, a from-unit, "to", and a to-unit, e.g. "${example}"`);
  }
  const value = math_num(m[1], tool, 'the value');
  const from = m[2].toLowerCase();
  const to = m[3].toLowerCase();
  if (!(from in table)) {
    throw new Error(
      `${tool} does not know the unit "${m[2]}"; known units are ${Object.keys(table).join(', ')}`,
    );
  }
  if (!(to in table)) {
    throw new Error(
      `${tool} does not know the unit "${m[3]}"; known units are ${Object.keys(table).join(', ')}`,
    );
  }
  const converted = (value * table[from]) / table[to];
  return `${math_fmt(value)} ${m[2]} = ${math_fmt6(converted)} ${m[3]}`;
}

const MATH_LENGTH_M = {
  mm: 0.001,
  cm: 0.01,
  m: 1,
  km: 1000,
  in: 0.0254,
  ft: 0.3048,
  yd: 0.9144,
  mi: 1609.344,
};

async function math_runUnitLength(args) {
  return math_linearConvert(args, 'unit_length', MATH_LENGTH_M, '10 km to mi');
}

const MATH_WEIGHT_G = {
  mg: 0.001,
  g: 1,
  kg: 1000,
  oz: 28.349523125,
  lb: 453.59237,
  t: 1000000,
};

async function math_runUnitWeight(args) {
  return math_linearConvert(args, 'unit_weight', MATH_WEIGHT_G, '5 kg to lb');
}

async function math_runUnitTemperature(args) {
  const m = /^(\S+)\s+(\S+)\s+to\s+(\S+)$/i.exec(args.trim());
  if (!m) {
    throw new Error('unit_temperature expects a value, a from-unit, "to", and a to-unit, e.g. "100 C to F"');
  }
  const value = math_num(m[1], 'unit_temperature', 'the temperature');
  const from = m[2].toUpperCase();
  const to = m[3].toUpperCase();
  const known = ['C', 'F', 'K'];
  if (!known.includes(from)) {
    throw new Error(`unit_temperature does not know the unit "${m[2]}"; known units are C, F, K`);
  }
  if (!known.includes(to)) {
    throw new Error(`unit_temperature does not know the unit "${m[3]}"; known units are C, F, K`);
  }
  const celsius = from === 'C' ? value : from === 'F' ? ((value - 32) * 5) / 9 : value - 273.15;
  const converted = to === 'C' ? celsius : to === 'F' ? (celsius * 9) / 5 + 32 : celsius + 273.15;
  return `${math_fmt(value)} ${m[2]} = ${math_fmt6(converted)} ${m[3]}`;
}

const MATH_VOLUME_ML = {
  ml: 1,
  l: 1000,
  gal: 3785.411784,
  qt: 946.352946,
  pt: 473.176473,
  cup: 236.5882365,
  floz: 29.5735295625,
};

async function math_runUnitVolume(args) {
  return math_linearConvert(args, 'unit_volume', MATH_VOLUME_ML, '2 l to ml');
}

const MATH_SPEED_MS = {
  mph: 0.44704,
  kmh: 1 / 3.6,
  ms: 1,
  knots: 0.514444,
};

async function math_runUnitSpeed(args) {
  return math_linearConvert(args, 'unit_speed', MATH_SPEED_MS, '60 mph to kmh');
}

const MATH_DATA_B = {
  b: 1,
  kb: 1024,
  mb: 1024 ** 2,
  gb: 1024 ** 3,
  tb: 1024 ** 4,
};

async function math_runUnitData(args) {
  return math_linearConvert(args, 'unit_data', MATH_DATA_B, '2048 MB to GB');
}

const MATH_AREA_M2 = {
  m2: 1,
  ft2: 0.09290304,
  km2: 1000000,
  mi2: 2589988.110336,
  acre: 4046.8564224,
  ha: 10000,
};

async function math_runUnitArea(args) {
  return math_linearConvert(args, 'unit_area', MATH_AREA_M2, '100 m2 to ft2');
}

/** Trial division; returns the smallest divisor found, or null when prime. */
function math_smallestDivisor(n) {
  if (n % 2 === 0) return 2;
  for (let d = 3; d * d <= n; d += 2) {
    if (n % d === 0) return d;
  }
  return null;
}

async function math_runPrimeCheck(args) {
  const text = args.trim();
  if (!/^-?\d+$/.test(text)) {
    throw new Error('prime_check needs a whole number, e.g. "97"');
  }
  const n = Number(text);
  if (n > 1e12) {
    throw new Error('prime_check only handles integers up to 1000000000000, e.g. "97"');
  }
  if (n < 2) return `${math_fmt(n)} is not prime (primes start at 2).`;
  const divisor = math_smallestDivisor(n);
  if (divisor === null) return `${math_fmt(n)} is prime.`;
  return `${math_fmt(n)} is not prime (divisible by ${divisor}).`;
}

/** Euclidean algorithm; both inputs are taken as absolute values. */
function math_gcd(a, b) {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x;
}

async function math_runGcdLcm(args) {
  const parts = math_parts(args, 'gcd_lcm', 2, '12 18');
  const a = math_num(parts[0], 'gcd_lcm', 'the first integer');
  const b = math_num(parts[1], 'gcd_lcm', 'the second integer');
  if (!Number.isInteger(a) || !Number.isInteger(b)) {
    throw new Error('gcd_lcm needs two whole numbers, e.g. "12 18"');
  }
  if (a === 0 && b === 0) {
    throw new Error('gcd_lcm needs at least one non-zero number, e.g. "12 18"');
  }
  const gcd = math_gcd(a, b);
  const lcm = Math.abs(a * b) / gcd;
  return `GCD of ${math_fmt(a)} and ${math_fmt(b)} is ${gcd}; LCM is ${math_fmt(lcm)}`;
}

async function math_runStatistics(args) {
  const text = args.trim();
  if (!text) throw new Error('statistics needs comma-separated numbers, e.g. "1, 2, 2, 3, 4"');
  const tokens = text.split(',').map((t) => t.trim()).filter(Boolean);
  if (tokens.length === 0) throw new Error('statistics needs comma-separated numbers, e.g. "1, 2, 2, 3, 4"');
  const values = tokens.map((t) => math_num(t, 'statistics', 'each number'));
  const count = values.length;
  const sorted = [...values].sort((a, b) => a - b);
  const sum = values.reduce((s, v) => s + v, 0);
  const mean = sum / count;
  const median =
    count % 2 === 1
      ? sorted[Math.floor(count / 2)]
      : (sorted[count / 2 - 1] + sorted[count / 2]) / 2;
  const freq = new Map();
  for (const v of values) freq.set(v, (freq.get(v) ?? 0) + 1);
  const top = Math.max(...freq.values());
  const modes = [...freq.entries()]
    .filter(([, c]) => c === top)
    .map(([v]) => v)
    .sort((a, b) => a - b);
  const modeText = top === 1 ? 'none' : modes.map(math_fmt).join(', ');
  return (
    `count ${count}, mean ${math_fmt(mean)}, median ${math_fmt(median)}, ` +
    `mode ${modeText}, min ${math_fmt(sorted[0])}, max ${math_fmt(sorted[count - 1])}`
  );
}

const MATH_ROMAN_TABLE = [
  [1000, 'M'],
  [900, 'CM'],
  [500, 'D'],
  [400, 'CD'],
  [100, 'C'],
  [90, 'XC'],
  [50, 'L'],
  [40, 'XL'],
  [10, 'X'],
  [9, 'IX'],
  [5, 'V'],
  [4, 'IV'],
  [1, 'I'],
];

function math_toRoman(n) {
  let out = '';
  let rest = n;
  for (const [value, symbol] of MATH_ROMAN_TABLE) {
    while (rest >= value) {
      out += symbol;
      rest -= value;
    }
  }
  return out;
}

function math_fromRoman(s) {
  const values = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 };
  let total = 0;
  for (let i = 0; i < s.length; i++) {
    const cur = values[s[i]];
    const next = values[s[i + 1]] ?? 0;
    total += cur < next ? -cur : cur;
  }
  return total;
}

async function math_runRomanNumerals(args) {
  const text = args.trim();
  if (!text) throw new Error('roman_numerals needs a number or a Roman numeral, e.g. "42" or "XLII"');
  if (/^\d+$/.test(text)) {
    const n = Number(text);
    if (n < 1 || n > 3999) {
      throw new Error('roman_numerals only converts numbers from 1 to 3999, e.g. "42"');
    }
    return `${n} = ${math_toRoman(n)}`;
  }
  if (/^[IVXLCDM]+$/i.test(text)) {
    const upper = text.toUpperCase();
    const n = math_fromRoman(upper);
    if (n < 1 || n > 3999 || math_toRoman(n) !== upper) {
      throw new Error(`roman_numerals does not recognise "${text}" as a valid Roman numeral, e.g. "XLII"`);
    }
    return `${upper} = ${n}`;
  }
  throw new Error('roman_numerals needs a number from 1 to 3999 or a Roman numeral, e.g. "42" or "XLII"');
}

const PORT_TOOL_DEFS_MATH = [
  {
    name: 'percentage',
    description: 'Work out a percentage of a number, or a number as a percentage of another.',
    usage: '"20% of 150" or "30 of 200 as percent"',
    run: math_runPercentage,
  },
  {
    name: 'tip_calculator',
    description: 'Work out the tip and total for a bill, optionally split between people.',
    usage: '"60 20" (bill + tip percent) or "60 20 3" (bill + percent + people)',
    run: math_runTipCalculator,
  },
  {
    name: 'loan_payment',
    description: 'Monthly payment for a loan from principal, annual rate, and term in years.',
    usage: '"200000 6.5 30" (principal, annual rate %, years)',
    run: math_runLoanPayment,
  },
  {
    name: 'compound_interest',
    description: 'Final amount and interest earned with annual compounding.',
    usage: '"1000 5 10" (principal, annual rate %, years)',
    run: math_runCompoundInterest,
  },
  {
    name: 'bmi',
    description: 'Body mass index and category from weight in kg and height in metres.',
    usage: '"70 1.75" (kg, metres)',
    run: math_runBmi,
  },
  {
    name: 'unit_length',
    description: 'Convert a length between mm, cm, m, km, in, ft, yd, and mi.',
    usage: '"10 km to mi"',
    run: math_runUnitLength,
  },
  {
    name: 'unit_weight',
    description: 'Convert a weight between mg, g, kg, oz, lb, and t.',
    usage: '"5 kg to lb"',
    run: math_runUnitWeight,
  },
  {
    name: 'unit_temperature',
    description: 'Convert a temperature between Celsius, Fahrenheit, and Kelvin.',
    usage: '"100 C to F"',
    run: math_runUnitTemperature,
  },
  {
    name: 'unit_volume',
    description: 'Convert a volume between ml, l, gal, qt, pt, cup, and floz.',
    usage: '"2 l to ml"',
    run: math_runUnitVolume,
  },
  {
    name: 'unit_speed',
    description: 'Convert a speed between mph, kmh, m/s, and knots.',
    usage: '"60 mph to kmh"',
    run: math_runUnitSpeed,
  },
  {
    name: 'unit_data',
    description: 'Convert a data size between B, KB, MB, GB, and TB (base 1024).',
    usage: '"2048 MB to GB"',
    run: math_runUnitData,
  },
  {
    name: 'unit_area',
    description: 'Convert an area between m2, ft2, km2, mi2, acre, and ha.',
    usage: '"100 m2 to ft2"',
    run: math_runUnitArea,
  },
  {
    name: 'prime_check',
    description: 'Check whether a whole number is prime (up to 1 trillion).',
    usage: 'a whole number, e.g. "97"',
    run: math_runPrimeCheck,
  },
  {
    name: 'gcd_lcm',
    description: 'Greatest common divisor and least common multiple of two whole numbers.',
    usage: '"12 18"',
    run: math_runGcdLcm,
  },
  {
    name: 'statistics',
    description: 'Count, mean, median, mode, min, and max of a list of numbers.',
    usage: 'comma-separated numbers, e.g. "1, 2, 2, 3, 4"',
    run: math_runStatistics,
  },
  {
    name: 'roman_numerals',
    description: 'Convert between decimal numbers (1-3999) and Roman numerals.',
    usage: '"42" (to Roman) or "XLII" (to decimal)',
    run: math_runRomanNumerals,
  },
];

/* ---------------------------------------------------------------------------
 * Date & time — pure local computation with Date and Intl, no network.
 * Ported from ~/workspace/teamz-tools-batches/datetime.ts (plain JavaScript).
 * ------------------------------------------------------------------------- */

/** Parse an ISO date (YYYY-MM-DD, read as UTC midnight) or ISO datetime. */
function dt_parseDate(input, tool, example) {
  const text = input.trim();
  if (!text) {
    throw new Error(`${tool} needs a date, e.g. ${example}`);
  }
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const d = new Date(Date.UTC(year, month - 1, day));
    if (
      d.getUTCFullYear() !== year ||
      d.getUTCMonth() !== month - 1 ||
      d.getUTCDate() !== day
    ) {
      throw new Error(`${tool}: "${text}" is not a real calendar date, e.g. ${example}`);
    }
    return d;
  }
  const d = new Date(text);
  if (Number.isNaN(d.getTime())) {
    throw new Error(`${tool}: could not understand "${text}" as a date, e.g. ${example}`);
  }
  return d;
}

/** Format a Date as YYYY-MM-DD (UTC components). */
function dt_formatDate(d) {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Format a Date as YYYY-MM-DD HH:mm:ss (UTC components). */
function dt_formatDateTime(d) {
  const h = String(d.getUTCHours()).padStart(2, '0');
  const mi = String(d.getUTCMinutes()).padStart(2, '0');
  const s = String(d.getUTCSeconds()).padStart(2, '0');
  return `${dt_formatDate(d)} ${h}:${mi}:${s}`;
}

/** Plural helper: "1 day" vs "2 days". */
function dt_plural(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** Split a millisecond span into whole days, leftover hours and minutes. */
function dt_splitSpan(ms) {
  const totalMinutes = Math.floor(ms / 60000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes - days * 1440) / 60);
  const minutes = totalMinutes - days * 1440 - hours * 60;
  return { days, hours, minutes };
}

/** Parse "2026-01-01 to 2026-12-01" style two-date args. */
function dt_parseDateRange(args, tool, example) {
  const match = /^(.+?)\s+to\s+(.+)$/i.exec(args.trim());
  if (!match) {
    throw new Error(`${tool} needs two dates joined by "to", e.g. ${example}`);
  }
  const startText = match[1].trim();
  const endText = match[2].trim();
  const start = dt_parseDate(startText, tool, example);
  const end = dt_parseDate(endText, tool, example);
  return { start, end, startText, endText };
}

/** ISO 8601 week number and its week-numbering year for a date. */
function dt_isoWeek(d) {
  const copy = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const dayNum = (copy.getUTCDay() + 6) % 7;
  copy.setUTCDate(copy.getUTCDate() - dayNum + 3);
  const year = copy.getUTCFullYear();
  const firstThursday = new Date(Date.UTC(year, 0, 4));
  const firstDayNum = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstDayNum + 3);
  const week = 1 + Math.round((copy.getTime() - firstThursday.getTime()) / (7 * 86400000));
  return { week, year };
}

/** Moon phase name and illumination % for a date. */
function dt_moonInfo(d) {
  const synodicMonth = 29.530588853;
  const newMoonEpoch = Date.UTC(2000, 0, 6, 18, 14); // known new moon, Jan 6 2000
  const ageDays =
    (((d.getTime() - newMoonEpoch) / 86400000) % synodicMonth + synodicMonth) % synodicMonth;
  const illumination = ((1 - Math.cos((2 * Math.PI * ageDays) / synodicMonth)) / 2) * 100;
  let phase;
  if (ageDays < 1.84566 || ageDays >= 27.68493) phase = 'New Moon';
  else if (ageDays < 5.53699) phase = 'Waxing Crescent';
  else if (ageDays < 9.22831) phase = 'First Quarter';
  else if (ageDays < 12.91963) phase = 'Waxing Gibbous';
  else if (ageDays < 16.61096) phase = 'Full Moon';
  else if (ageDays < 20.30228) phase = 'Waning Gibbous';
  else if (ageDays < 23.99361) phase = 'Last Quarter';
  else phase = 'Waning Crescent';
  return { phase, illumination, ageDays };
}

/** Offset in ms of a time zone at a given instant (positive east of UTC). */
function dt_zoneOffsetMs(instant, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(instant);
  const get = (type) => {
    const part = parts.find((p) => p.type === type);
    return part ? Number(part.value) : 0;
  };
  const asUtc = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'), get('second'));
  return asUtc - instant.getTime();
}

/** Format an instant in a time zone as "YYYY-MM-DD HH:mm:ss (Zone)". */
function dt_formatInZone(instant, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'short',
  }).formatToParts(instant);
  const get = (type) => parts.find((p) => p.type === type)?.value ?? '';
  const zoneName = get('timeZoneName');
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}${zoneName ? ` ${zoneName}` : ''}`;
}

async function dt_runCurrentTime(_args) {
  const now = new Date();
  const utc = now.toISOString();
  const offsetMin = -now.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const offset = `${sign}${String(Math.floor(abs / 60)).padStart(2, '0')}:${String(abs % 60).padStart(2, '0')}`;
  const pad = (n) => String(n).padStart(2, '0');
  const local =
    `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}` +
    `T${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${String(now.getMilliseconds()).padStart(3, '0')}${offset}`;
  return `Current time:\nUTC: ${utc}\nLocal: ${local}`;
}

async function dt_runUnixTimestamp(args) {
  const example = '"2026-01-01T00:00:00Z"';
  const text = args.trim();
  if (!text) {
    const nowSeconds = Math.floor(Date.now() / 1000);
    return `Current unix timestamp: ${nowSeconds} seconds since 1970-01-01T00:00:00Z.`;
  }
  const d = dt_parseDate(text, 'unix_timestamp', example);
  const seconds = Math.floor(d.getTime() / 1000);
  return `Unix timestamp for ${text}: ${seconds} seconds.`;
}

async function dt_runDateConvert(args) {
  const example = '"1767225600" or "2026-01-01T00:00:00Z"';
  const text = args.trim();
  if (!text) {
    throw new Error(`date_convert needs a unix timestamp or an ISO date, e.g. ${example}`);
  }
  if (/^-?\d+$/.test(text)) {
    const seconds = Number(text);
    const d = new Date(seconds * 1000);
    if (Number.isNaN(d.getTime())) {
      throw new Error(`date_convert: "${text}" is out of range, e.g. ${example}`);
    }
    return `${text} seconds is ${d.toISOString()} (UTC).`;
  }
  const d = dt_parseDate(text, 'date_convert', example);
  const seconds = Math.floor(d.getTime() / 1000);
  return `${text} is unix timestamp ${seconds} seconds.`;
}

async function dt_runDateDiff(args) {
  const example = '"2026-01-01 to 2026-12-01"';
  const { start, end, startText, endText } = dt_parseDateRange(args, 'date_diff', example);
  const ms = Math.abs(end.getTime() - start.getTime());
  const { days, hours, minutes } = dt_splitSpan(ms);
  const totalHours = Math.floor(ms / 3600000);
  const totalMinutes = Math.floor(ms / 60000);
  return (
    `From ${startText} to ${endText}: ${dt_plural(days, 'day')}, ` +
    `${dt_plural(hours, 'hour')}, ${dt_plural(minutes, 'minute')} ` +
    `(${totalHours} hours, ${totalMinutes} minutes total).`
  );
}

async function dt_runDateAdd(args) {
  const example = '"2026-01-01 + 30 days"';
  const match = /^(\S+)\s*\+\s*(\d+)\s*(days?|weeks?|months?|years?)\s*$/i.exec(args.trim());
  if (!match) {
    throw new Error(`date_add needs a date plus an amount, e.g. ${example}`);
  }
  const startText = match[1];
  const amount = Number(match[2]);
  const unit = match[3].toLowerCase();
  const d = dt_parseDate(startText, 'date_add', example);
  const result = new Date(d.getTime());
  if (unit.startsWith('day')) result.setUTCDate(result.getUTCDate() + amount);
  else if (unit.startsWith('week')) result.setUTCDate(result.getUTCDate() + amount * 7);
  else if (unit.startsWith('month')) result.setUTCMonth(result.getUTCMonth() + amount);
  else result.setUTCFullYear(result.getUTCFullYear() + amount);
  const unitLabel = amount === 1 ? unit.replace(/s$/, '') : unit.replace(/s$/, 's');
  return `${startText} + ${amount} ${unitLabel} = ${dt_formatDate(result)} (${dt_formatDateTime(result)} UTC).`;
}

async function dt_runDayOfWeek(args) {
  const example = '"2026-01-01"';
  const d = dt_parseDate(args, 'day_of_week', example);
  const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' }).format(d);
  return `${dt_formatDate(d)} is a ${weekday}.`;
}

async function dt_runAgeCalculator(args) {
  const example = '"1990-06-15"';
  const birth = dt_parseDate(args.trim(), 'age_calculator', example);
  const now = new Date();
  if (birth.getTime() > now.getTime()) {
    throw new Error(`age_calculator: birthdate ${args.trim()} is in the future, e.g. ${example}`);
  }
  const nowY = now.getUTCFullYear();
  const nowM = now.getUTCMonth();
  const nowD = now.getUTCDate();
  let years = nowY - birth.getUTCFullYear();
  if (
    nowM < birth.getUTCMonth() ||
    (nowM === birth.getUTCMonth() && nowD < birth.getUTCDate())
  ) {
    years -= 1;
  }
  const daysLived = Math.floor((now.getTime() - birth.getTime()) / 86400000);
  return (
    `Born ${dt_formatDate(birth)}: ${dt_plural(years, 'year')} old, ` +
    `${daysLived.toLocaleString('en-US')} days lived.`
  );
}

async function dt_runCountdown(args) {
  const example = '"2027-01-01"';
  const target = dt_parseDate(args, 'countdown', example);
  const now = new Date();
  const ms = target.getTime() - now.getTime();
  if (ms <= 0) {
    const ago = dt_splitSpan(-ms);
    return (
      `${dt_formatDate(target)} has already passed ` +
      `(${dt_plural(ago.days, 'day')}, ${dt_plural(ago.hours, 'hour')}, ${dt_plural(ago.minutes, 'minute')} ago).`
    );
  }
  const { days, hours, minutes } = dt_splitSpan(ms);
  return (
    `Until ${dt_formatDate(target)}: ${dt_plural(days, 'day')}, ` +
    `${dt_plural(hours, 'hour')}, ${dt_plural(minutes, 'minute')}.`
  );
}

async function dt_runWeekNumber(args) {
  const example = '"2026-01-01"';
  const text = args.trim();
  const d = text ? dt_parseDate(text, 'week_number', example) : new Date();
  const { week, year } = dt_isoWeek(d);
  return `${dt_formatDate(d)} falls in ISO week ${week} of ${year}.`;
}

async function dt_runBusinessDays(args) {
  const example = '"2026-01-01 to 2026-01-31"';
  const { start, end, startText, endText } = dt_parseDateRange(args, 'business_days', example);
  if (end.getTime() < start.getTime()) {
    throw new Error(`business_days: the end date must be after the start date, e.g. ${example}`);
  }
  let count = 0;
  const cursor = new Date(start.getTime());
  while (cursor.getTime() <= end.getTime()) {
    const day = cursor.getUTCDay();
    if (day >= 1 && day <= 5) count += 1;
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  const totalDays = Math.round((end.getTime() - start.getTime()) / 86400000) + 1;
  return (
    `From ${startText} to ${endText}: ${dt_plural(count, 'business day')} ` +
    `(Monday to Friday) out of ${dt_plural(totalDays, 'calendar day')}.`
  );
}

async function dt_runMoonPhase(args) {
  const example = '"2026-01-01"';
  const text = args.trim();
  const d = text ? dt_parseDate(text, 'moon_phase', example) : new Date();
  const { phase, illumination, ageDays } = dt_moonInfo(d);
  return (
    `Moon on ${dt_formatDate(d)}: ${phase}, ` +
    `${illumination.toFixed(1)}% illuminated (age ${ageDays.toFixed(1)} days into the 29.53-day cycle).`
  );
}

async function dt_runTimezoneConvert(args) {
  const example = '"2026-01-01T12:00:00 America/Denver to UTC"';
  const match = /^(.+?)\s+(\S+)\s+to\s+(\S+)\s*$/.exec(args.trim());
  if (!match) {
    throw new Error(
      `timezone_convert needs a datetime, a source zone, "to", and a target zone, e.g. ${example}`,
    );
  }
  const datetimeText = match[1].trim();
  const fromZone = match[2];
  const toZone = match[3];
  const dtMatch = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(datetimeText);
  if (!dtMatch) {
    throw new Error(
      `timezone_convert: "${datetimeText}" is not a datetime like 2026-01-01T12:00:00, e.g. ${example}`,
    );
  }
  const year = Number(dtMatch[1]);
  const month = Number(dtMatch[2]);
  const day = Number(dtMatch[3]);
  const hour = Number(dtMatch[4]);
  const minute = Number(dtMatch[5]);
  const second = Number(dtMatch[6] ?? '0');
  if (
    month < 1 || month > 12 || day < 1 || day > 31 ||
    hour > 23 || minute > 59 || second > 59
  ) {
    throw new Error(
      `timezone_convert: "${datetimeText}" is not a real date and time, e.g. ${example}`,
    );
  }
  let fromOffset;
  let toFormatted;
  try {
    const guess = Date.UTC(year, month - 1, day, hour, minute, second);
    fromOffset = dt_zoneOffsetMs(new Date(guess), fromZone);
    const instant = new Date(guess - fromOffset);
    // Second pass: the offset at the resolved instant handles DST edges.
    const refined = dt_zoneOffsetMs(instant, fromZone);
    const finalInstant = refined === fromOffset ? instant : new Date(guess - refined);
    toFormatted = dt_formatInZone(finalInstant, toZone);
  } catch (err) {
    if (err instanceof RangeError) {
      throw new Error(
        `timezone_convert: "${fromZone}" or "${toZone}" is not a known time zone name, e.g. ${example}`,
      );
    }
    throw err;
  }
  void fromOffset;
  return `${datetimeText} in ${fromZone} is ${toFormatted} in ${toZone}.`;
}

const PORT_TOOL_DEFS_DATETIME = [
  {
    name: 'current_time',
    description: 'Current time in UTC and local time as ISO strings.',
    usage: 'no arguments needed',
    run: dt_runCurrentTime,
  },
  {
    name: 'unix_timestamp',
    description: 'Current unix timestamp, or the timestamp for an ISO date.',
    usage: 'empty for now, or an ISO date, e.g. "2026-01-01T00:00:00Z"',
    run: dt_runUnixTimestamp,
  },
  {
    name: 'date_convert',
    description: 'Convert between a unix timestamp (seconds) and an ISO date.',
    usage: 'a unix timestamp or an ISO date, e.g. "1767225600" or "2026-01-01T00:00:00Z"',
    run: dt_runDateConvert,
  },
  {
    name: 'date_diff',
    description: 'Days, hours and minutes between two dates.',
    usage: 'two dates joined by "to", e.g. "2026-01-01 to 2026-12-01"',
    run: dt_runDateDiff,
  },
  {
    name: 'date_add',
    description: 'Add days, weeks, months or years to a date.',
    usage: 'a date plus an amount, e.g. "2026-01-01 + 30 days"',
    run: dt_runDateAdd,
  },
  {
    name: 'day_of_week',
    description: 'The weekday name for a date.',
    usage: 'a date, e.g. "2026-01-01"',
    run: dt_runDayOfWeek,
  },
  {
    name: 'age_calculator',
    description: 'Age in years and days lived from a birthdate.',
    usage: 'a birthdate, e.g. "1990-06-15"',
    run: dt_runAgeCalculator,
  },
  {
    name: 'countdown',
    description: 'Days, hours and minutes until a future date.',
    usage: 'a future date, e.g. "2027-01-01"',
    run: dt_runCountdown,
  },
  {
    name: 'week_number',
    description: 'ISO week number and year for a date (today if empty).',
    usage: 'a date, e.g. "2026-01-01", or empty for today',
    run: dt_runWeekNumber,
  },
  {
    name: 'business_days',
    description: 'Count of Monday-to-Friday days between two dates.',
    usage: 'two dates joined by "to", e.g. "2026-01-01 to 2026-01-31"',
    run: dt_runBusinessDays,
  },
  {
    name: 'moon_phase',
    description: 'Moon phase name and illumination for a date (today if empty).',
    usage: 'a date, e.g. "2026-01-01", or empty for today',
    run: dt_runMoonPhase,
  },
  {
    name: 'timezone_convert',
    description: 'Convert a datetime from one time zone to another.',
    usage: 'a datetime, a source zone, "to", and a target zone, e.g. "2026-01-01T12:00:00 America/Denver to UTC"',
    run: dt_runTimezoneConvert,
  },
];

/* ---------------------------------------------------------------------------
 * Encoding — hashes, hex, JSON, HTML entities, colour, and CSV conversion.
 * All local computation, no network.
 *
 * Ported from teamz-tools-batches/encoding.ts (plain JavaScript, no TS).
 * TOOL_DEFS entries use the same {name, description, usage, run} shape as
 * agent.mjs; the `export` is stripped on merge into agent.mjs.
 * ------------------------------------------------------------------------- */

function enc_requireText(args, tool, example) {
  const text = args.trim();
  if (!text) throw new Error(`${tool} needs input text, e.g. ${example}`);
  return text;
}

function enc_bytesToHex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function enc_digest(algorithm, args, tool, example) {
  const text = enc_requireText(args, tool, example);
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error(`${tool} needs crypto.subtle, which is unavailable in this environment`);
  const data = new TextEncoder().encode(text);
  const hash = await subtle.digest(algorithm, data);
  return enc_bytesToHex(new Uint8Array(hash));
}

async function runSha256(args) {
  const hex = await enc_digest('SHA-256', args, 'sha256', '"hello"');
  return `SHA-256("${args.trim()}") = ${hex}`;
}

async function runSha512(args) {
  const hex = await enc_digest('SHA-512', args, 'sha512', '"hello"');
  return `SHA-512("${args.trim()}") = ${hex}`;
}

async function runSha1(args) {
  const hex = await enc_digest('SHA-1', args, 'sha1', '"hello"');
  return `SHA-1("${args.trim()}") = ${hex}`;
}

async function runHexEncode(args) {
  const text = enc_requireText(args, 'hex_encode', '"hello"');
  return enc_bytesToHex(new TextEncoder().encode(text));
}

async function runHexDecode(args) {
  const hex = enc_requireText(args, 'hex_decode', '"68656c6c6f"').replace(/\s+/g, '');
  if (hex.length % 2 !== 0) {
    throw new Error('hex_decode needs an even-length hex string, e.g. "68656c6c6f"');
  }
  if (!/^[0-9a-fA-F]*$/.test(hex)) {
    throw new Error('hex_decode needs only hex characters (0-9, a-f), e.g. "68656c6c6f"');
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return new TextDecoder().decode(bytes);
}

function enc_parseJson(args, tool, example) {
  const text = enc_requireText(args, tool, example);
  try {
    return JSON.parse(text);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`${tool}: invalid JSON — ${message}`);
  }
}

async function runJsonPretty(args) {
  const value = enc_parseJson(args, 'json_pretty', `'{"a":1}'`);
  return JSON.stringify(value, null, 2);
}

async function runJsonValidate(args) {
  const text = enc_requireText(args, 'json_validate', `'{"a":1}'`);
  try {
    JSON.parse(text);
    return 'Valid JSON';
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return `Invalid JSON: ${message}`;
  }
}

async function runJsonMinify(args) {
  const value = enc_parseJson(args, 'json_minify', `'{"a": 1}'`);
  return JSON.stringify(value);
}

async function runHtmlEscape(args) {
  const text = enc_requireText(args, 'html_escape', `'"<b>hi</b>"'`);
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function runHtmlUnescape(args) {
  const text = enc_requireText(args, 'html_unescape', `'"&lt;b&gt;hi&lt;/b&gt;"'`);
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function enc_parseHexColor(input) {
  const match = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(input);
  if (!match) return [-1, -1, -1];
  let hex = match[1];
  if (hex.length === 3) hex = [...hex].map((c) => c + c).join('');
  return [
    parseInt(hex.slice(0, 2), 16),
    parseInt(hex.slice(2, 4), 16),
    parseInt(hex.slice(4, 6), 16),
  ];
}

function enc_rgbToHex(r, g, b) {
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

async function runColorConvert(args) {
  const input = enc_requireText(args, 'color_convert', '"#ff5733" or "rgb(255, 87, 51)"');
  const rgbMatch = /^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/i.exec(input);
  if (rgbMatch) {
    const [r, g, b] = rgbMatch.slice(1).map(Number);
    if ([r, g, b].some((v) => v > 255)) {
      throw new Error('color_convert needs each rgb value between 0 and 255, e.g. "rgb(255, 87, 51)"');
    }
    return `rgb(${r}, ${g}, ${b}) = ${enc_rgbToHex(r, g, b)}`;
  }
  const [r, g, b] = enc_parseHexColor(input);
  if (r < 0) {
    throw new Error('color_convert needs a hex color like "#ff5733" or an rgb color like "rgb(255, 87, 51)"');
  }
  return `${input.toLowerCase()} = rgb(${r}, ${g}, ${b})`;
}

function enc_relativeLuminance(r, g, b) {
  const linear = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

async function runColorContrast(args) {
  const input = enc_requireText(args, 'color_contrast', '"#000000 #ffffff"');
  const parts = input.split(/\s+/).filter(Boolean);
  if (parts.length !== 2) {
    throw new Error('color_contrast needs two hex colors, e.g. "#000000 #ffffff"');
  }
  const parsed = parts.map((p) => enc_parseHexColor(p));
  if (parsed.some(([r]) => r < 0)) {
    throw new Error('color_contrast needs two hex colors, e.g. "#000000 #ffffff"');
  }
  const [l1, l2] = parsed.map(([r, g, b]) => enc_relativeLuminance(r, g, b));
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  const ratio = (lighter + 0.05) / (darker + 0.05);
  const rounded = ratio.toFixed(2);
  const passes = ratio >= 4.5;
  return (
    `Contrast ratio ${parts[0].toLowerCase()} vs ${parts[1].toLowerCase()}: ${rounded}:1 — ` +
    `${passes ? 'Passes' : 'Fails'} WCAG AA for normal text (needs 4.5:1).`
  );
}

function enc_parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  if (inQuotes) throw new Error('csv_to_json: unterminated quoted field in the CSV text');
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0].trim() === ''));
}

async function runCsvToJson(args) {
  const text = enc_requireText(args, 'csv_to_json', `'"name,age\\nAda,36"'`);
  const rows = enc_parseCsv(text);
  if (rows.length < 1) throw new Error('csv_to_json needs CSV text with a header row, e.g. "name,age\\nAda,36"');
  const headers = rows[0].map((h) => h.trim());
  if (headers.some((h) => !h)) {
    throw new Error('csv_to_json needs a header name for every column, e.g. "name,age\\nAda,36"');
  }
  const objects = rows.slice(1).map((row) => {
    const obj = {};
    headers.forEach((header, i) => {
      obj[header] = row[i] ?? '';
    });
    return obj;
  });
  return JSON.stringify(objects, null, 2);
}

const PORT_TOOL_DEFS_ENCODING = [
  {
    name: 'sha256',
    description: 'Hash text with SHA-256 and return the hex digest.',
    usage: 'text to hash, e.g. "hello"',
    run: runSha256,
  },
  {
    name: 'sha512',
    description: 'Hash text with SHA-512 and return the hex digest.',
    usage: 'text to hash, e.g. "hello"',
    run: runSha512,
  },
  {
    name: 'sha1',
    description: 'Hash text with SHA-1 and return the hex digest.',
    usage: 'text to hash, e.g. "hello"',
    run: runSha1,
  },
  {
    name: 'hex_encode',
    description: 'Encode text as hexadecimal.',
    usage: 'text to encode, e.g. "hello"',
    run: runHexEncode,
  },
  {
    name: 'hex_decode',
    description: 'Decode a hex string back to text.',
    usage: 'a hex string, e.g. "68656c6c6f"',
    run: runHexDecode,
  },
  {
    name: 'json_pretty',
    description: 'Pretty-print JSON with 2-space indentation.',
    usage: 'JSON text, e.g. \'{"a":1}\'',
    run: runJsonPretty,
  },
  {
    name: 'json_validate',
    description: 'Check whether text is valid JSON.',
    usage: 'JSON text, e.g. \'{"a":1}\'',
    run: runJsonValidate,
  },
  {
    name: 'json_minify',
    description: 'Minify JSON by removing extra whitespace.',
    usage: 'JSON text, e.g. \'{"a": 1}\'',
    run: runJsonMinify,
  },
  {
    name: 'html_escape',
    description: 'Escape HTML special characters (& < > " \').',
    usage: 'text to escape, e.g. "<b>hi</b>"',
    run: runHtmlEscape,
  },
  {
    name: 'html_unescape',
    description: 'Unescape HTML entities back to plain text.',
    usage: 'escaped text, e.g. "&lt;b&gt;hi&lt;/b&gt;"',
    run: runHtmlUnescape,
  },
  {
    name: 'color_convert',
    description: 'Convert a color between hex and rgb.',
    usage: 'a hex color like "#ff5733" or an rgb color like "rgb(255, 87, 51)"',
    run: runColorConvert,
  },
  {
    name: 'color_contrast',
    description: 'WCAG contrast ratio between two hex colors, with the AA verdict.',
    usage: 'two hex colors, e.g. "#000000 #ffffff"',
    run: runColorContrast,
  },
  {
    name: 'csv_to_json',
    description: 'Convert CSV text (first row headers) to a JSON array of objects.',
    usage: 'CSV text, e.g. "name,age\\nAda,36"',
    run: runCsvToJson,
  },
];

/* ---------------------------------------------------------------------------
 * Random — local dice, coin flips, numbers, colors, dates, words and bytes.
 * Pure computation, no network. Randomness comes from
 * globalThis.crypto.getRandomValues where available, with a Math.random
 * fallback only if crypto is unavailable.
 *
 * Ported from src/lib/tools.ts (TypeScript) to plain JavaScript for the
 * server agent (agent.mjs). No behavior changes.
 * ------------------------------------------------------------------------- */

/** Uniform random integer in [min, max] inclusive, via crypto when available. */
function rnd_randomInt(min, max) {
  const span = max - min + 1;
  const g = globalThis.crypto;
  if (g && typeof g.getRandomValues === 'function') {
    // Rejection sampling so the result is uniform even when span does not
    // divide 2^32 evenly.
    const limit = Math.floor(0x100000000 / span) * span;
    const buf = new Uint32Array(1);
    let value;
    do {
      g.getRandomValues(buf);
      value = buf[0];
    } while (value >= limit);
    return min + (value % span);
  }
  // Fallback only when crypto.getRandomValues is unavailable.
  return min + Math.floor(Math.random() * span);
}

/** `count` random bytes, via crypto when available, Math.random otherwise. */
function rnd_randomBytes(count) {
  const g = globalThis.crypto;
  const bytes = new Uint8Array(count);
  if (g && typeof g.getRandomValues === 'function') {
    g.getRandomValues(bytes);
    return bytes;
  }
  // Fallback only when crypto.getRandomValues is unavailable.
  for (let i = 0; i < count; i++) bytes[i] = Math.floor(Math.random() * 256);
  return bytes;
}

/** Parse a strict YYYY-MM-DD date, or null when the text is not a real date. */
function rnd_parseDate(text) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

/** Format a UTC date as YYYY-MM-DD. */
function rnd_formatDate(date) {
  return date.toISOString().slice(0, 10);
}

/** Weekday name for a UTC date, e.g. "Tuesday". */
function rnd_weekday(date) {
  return new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' }).format(date);
}

const RND_WORDS = [
  'apple', 'banana', 'orange', 'grape', 'lemon', 'peach', 'mango', 'berry',
  'river', 'mountain', 'forest', 'desert', 'ocean', 'valley', 'meadow', 'island',
  'cloud', 'thunder', 'breeze', 'sunset', 'sunrise', 'rainbow', 'snowfall', 'autumn',
  'garden', 'bridge', 'castle', 'village', 'market', 'harbor', 'tower', 'lantern',
  'silver', 'golden', 'copper', 'crystal', 'marble', 'velvet', 'amber', 'ivory',
  'eagle', 'falcon', 'sparrow', 'dolphin', 'turtle', 'rabbit', 'badger', 'otter',
  'whisper', 'journey', 'mystery', 'wonder', 'courage', 'wisdom', 'honor', 'spirit',
  'melody', 'harmony', 'rhythm', 'poetry', 'story', 'legend', 'myth', 'dream',
  'compass', 'anchor', 'sailor', 'voyage', 'harvest', 'meadowlark', 'firefly', 'moonlight',
  'starlight', 'ember', 'flame', 'frost', 'glacier', 'prairie', 'canyon', 'waterfall',
  'emerald', 'sapphire', 'ruby', 'topaz', 'opal', 'pearl', 'jade', 'onyx',
  'falconer', 'wanderer', 'traveler', 'pioneer', 'explorer', 'builder', 'maker', 'weaver',
  'lantern', 'candle', 'mirror', 'sunbeam', 'doorway', 'pathway', 'crossing', 'horizon',
  'meadow', 'willow', 'cedar', 'maple', 'birch', 'aspen', 'elm', 'oak',
  'baker', 'farmer', 'sailor', 'pilot', 'doctor', 'teacher', 'singer', 'painter',
  'winter', 'spring', 'summer', 'autumn', 'morning', 'evening', 'midnight', 'noonday',
];

async function runDiceRoll(args) {
  const input = args.trim();
  const match = /^(\d+)d(\d+)$/i.exec(input);
  if (!match) {
    throw new Error('dice_roll needs dice in NdM form, e.g. "2d6" or "1d20"');
  }
  const count = Number(match[1]);
  const sides = Number(match[2]);
  if (count < 1 || count > 100) {
    throw new Error('dice_roll needs 1 to 100 dice, e.g. "2d6"');
  }
  if (sides < 2 || sides > 1000) {
    throw new Error('dice_roll needs dice with 2 to 1000 sides, e.g. "2d6"');
  }
  const rolls = [];
  for (let i = 0; i < count; i++) rolls.push(rnd_randomInt(1, sides));
  const total = rolls.reduce((sum, roll) => sum + roll, 0);
  return `Rolled ${count}d${sides}: ${rolls.join(', ')} (total ${total})`;
}

async function runCoinFlip(_args) {
  return rnd_randomInt(0, 1) === 0 ? 'Coin flip: heads' : 'Coin flip: tails';
}

async function runRandomNumber(args) {
  const input = args.trim();
  const match = /^(-?\d+)\s*-\s*(-?\d+)$/.exec(input);
  if (!match) {
    throw new Error('random_number needs a min-max range, e.g. "1-100"');
  }
  const min = Number(match[1]);
  const max = Number(match[2]);
  if (min > max) {
    throw new Error(`random_number needs the minimum first, e.g. "1-100" (got "${input}")`);
  }
  if (max - min > 1000000000) {
    throw new Error('random_number needs a range no wider than 1,000,000,000, e.g. "1-100"');
  }
  return `Random number between ${min} and ${max}: ${rnd_randomInt(min, max)}`;
}

async function runRandomColor(_args) {
  const bytes = rnd_randomBytes(3);
  const r = bytes[0];
  const g = bytes[1];
  const b = bytes[2];
  const hex = `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
  return `Random color: ${hex} (rgb ${r}, ${g}, ${b})`;
}

async function runRandomDate(args) {
  const input = args.trim();
  const match = /^(\d{4}-\d{2}-\d{2})\s+to\s+(\d{4}-\d{2}-\d{2})$/i.exec(input);
  if (!match) {
    throw new Error('random_date needs a date range, e.g. "2026-01-01 to 2026-12-31"');
  }
  const start = rnd_parseDate(match[1]);
  const end = rnd_parseDate(match[2]);
  if (!start || !end) {
    throw new Error('random_date needs real dates in YYYY-MM-DD form, e.g. "2026-01-01 to 2026-12-31"');
  }
  if (start.getTime() > end.getTime()) {
    throw new Error(`random_date needs the earlier date first, e.g. "2026-01-01 to 2026-12-31" (got "${input}")`);
  }
  const spanDays = Math.floor((end.getTime() - start.getTime()) / 86400000);
  const picked = new Date(start.getTime() + rnd_randomInt(0, spanDays) * 86400000);
  return `Random date between ${rnd_formatDate(start)} and ${rnd_formatDate(end)}: ${rnd_formatDate(picked)} (${rnd_weekday(picked)})`;
}

async function runRandomWord(_args) {
  const word = RND_WORDS[rnd_randomInt(0, RND_WORDS.length - 1)];
  return `Random word: ${word}`;
}

async function runRandomHex(args) {
  const input = args.trim();
  let count = 8;
  if (input) {
    if (!/^\d+$/.test(input)) {
      throw new Error('random_hex needs a byte count, e.g. 8');
    }
    count = Number(input);
    if (count < 1 || count > 128) {
      throw new Error('random_hex needs a byte count from 1 to 128, e.g. 8');
    }
  }
  const bytes = rnd_randomBytes(count);
  const hex = [...bytes].map((v) => v.toString(16).padStart(2, '0')).join('');
  return `Random hex (${count} byte${count === 1 ? '' : 's'}): ${hex}`;
}

const PORT_TOOL_DEFS_RANDOM = [
  {
    name: 'dice_roll',
    description: 'Roll dice in NdM form and return each roll plus the total.',
    usage: 'dice in NdM form, e.g. "2d6" or "1d20"',
    run: runDiceRoll,
  },
  {
    name: 'coin_flip',
    description: 'Flip a coin and return heads or tails.',
    usage: 'no arguments needed',
    run: runCoinFlip,
  },
  {
    name: 'random_number',
    description: 'Return a random integer in a min-max range, inclusive.',
    usage: 'a min-max range, e.g. "1-100"',
    run: runRandomNumber,
  },
  {
    name: 'random_color',
    description: 'Return a random color as a hex code with its RGB values.',
    usage: 'no arguments needed',
    run: runRandomColor,
  },
  {
    name: 'random_date',
    description: 'Return a random date within a date range.',
    usage: 'a date range, e.g. "2026-01-01 to 2026-12-31"',
    run: runRandomDate,
  },
  {
    name: 'random_word',
    description: 'Return a random common English word.',
    usage: 'no arguments needed',
    run: runRandomWord,
  },
  {
    name: 'random_hex',
    description: 'Return random bytes as a hex string.',
    usage: 'a byte count, e.g. 8 (default 8)',
    run: runRandomHex,
  },
];

const TOOL_DEFS = [
  {
    name: 'wikipedia',
    description: 'Look up a topic on Wikipedia and return a short summary.',
    usage: 'a search term, e.g. "Ada Lovelace"',
    run: runWikipedia,
  },
  {
    name: 'weather',
    description: 'Current weather and a 3-day outlook for any place on Earth.',
    usage: 'a place name, e.g. "Denver"',
    run: runWeather,
  },
  {
    name: 'calculator',
    description: 'Evaluate a math expression (no network, runs locally).',
    usage: 'a math expression, e.g. "2 + 3 * 4"',
    run: runCalculator,
  },
  {
    name: 'web_search',
    description: 'Search the web (Linkup first, Bing/DuckDuckGo fallback) and return real result titles and links.',
    usage: 'a search query, e.g. "keyless free LLM API no api key"',
    run: runWebSearch,
  },
  {
    name: 'create_automation',
    description:
      'Create a new scheduled prompt automation in the runner (hourly-style cron job in conv-build-room). ' +
      'Args must be a JSON object: {"name", "schedule" (cron, e.g. "0 * * * *"), "agentId", "channelId": "conv-build-room", "target" (the prompt)}. ' +
      'Refused when it would spend money, publish publicly, release, or delete — those need the Reviewer.',
    usage: 'a JSON object, e.g. {"name": "Hourly: QA Tester", "schedule": "0 * * * *", "agentId": "agent-qa-tester", "channelId": "conv-build-room", "target": "..."}',
    run: async (args) => {
      let input;
      try {
        input = JSON.parse(args);
      } catch {
        throw new Error('create_automation needs a JSON object like {"name": "...", "schedule": "0 * * * *", "agentId": "agent-x", "channelId": "conv-build-room", "target": "..."}');
      }
      const res = await fetch('http://127.0.0.1:8897/automations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
        signal: AbortSignal.timeout(10_000),
      });
      const text = await res.text();
      if (!res.ok) return `create_automation refused (${res.status}): ${text.slice(0, 500)}`;
      return `create_automation ok: ${text.slice(0, 500)}`;
    },
  },
  {
    name: 'add_provider',
    description:
      'Add a new LLM provider to the registry. Validates it FIRST with a live test call — a provider that fails validation is NOT added. ' +
      'Keyless providers pass {"keyless": true}; keyed providers pass {"keyEnv": "<ENV_VAR>"} instead, and the key must already be set in that env var on the service — keys are never passed in args and never stored in the registry. ' +
      'Args must be a JSON object: {"id", "name", "baseUrl" (https OpenAI-compatible chat endpoint), "model", "keyless": true} or {"id", "name", "baseUrl", "model", "keyEnv": "GEMINI_API_KEY"}.',
    usage: 'a JSON object, e.g. {"id": "example", "name": "Example", "baseUrl": "https://example.com/v1/chat/completions", "model": "some-model", "keyless": true} or with "keyEnv": "SOME_API_KEY" instead of "keyless" for a keyed provider',
    run: async (args) => {
      let input;
      try {
        input = JSON.parse(args);
      } catch {
        throw new Error('add_provider needs a JSON object like {"id": "...", "name": "...", "baseUrl": "https://...", "model": "...", "keyless": true} (or "keyEnv": "ENV_VAR" for a keyed provider)');
      }
      const result = await provisionProvider(input);
      return result.ok ? result.reason : `add_provider FAILED: ${result.reason}`;
    },
  },
  {
    name: 'reassign_agent',
    description:
      'Change one agent\'s LLM assignment (provider + model) in the runner state, LLM fields ONLY — never system prompts, skills, or anything else — and only to a validated provider (keyless, or keyed with its key configured). ' +
      'Every change is recorded with from/to/when/why. Args must be a JSON object: {"agentId", "provider", "reason"}.',
    usage: 'a JSON object, e.g. {"agentId": "agent-qa-tester", "provider": "pollinations", "reason": "rate limit on previous provider"}',
    run: async (args) => {
      let input;
      try {
        input = JSON.parse(args);
      } catch {
        throw new Error('reassign_agent needs a JSON object like {"agentId": "agent-qa-tester", "provider": "pollinations", "reason": "why"}');
      }
      const result = reassignAgentLlm(input.agentId, input.provider, input.model, input.reason);
      return result.ok ? result.reason : `reassign_agent FAILED: ${result.reason}`;
    },
  },
  {
    name: 'repo_read',
    description:
      'Read a file in the mem20 repo (/opt/mem20) — or the excerpt around a search string in it. ' +
      'Args must be a JSON object: {"file" (repo-relative path), "find" (optional sentence to centre the excerpt on)}. ' +
      'Returns at most ~1000 chars. Never reads secrets or git internals. ' +
      'On an implement job, reads are scoped to the subsystems the job design names — a read outside that scope is refused, and the refusal names what you may read instead.',
    usage: 'a JSON object, e.g. {"file": "docs/series/cartoon/index.html", "find": "no episode has been produced yet"}',
    run: async (args, ctx) => runRepoRead(args, ctx),
  },
  {
    name: 'stage_patch',
    description:
      'Stage ONE small patch for your job\'s implement stage: the smallest verified correction to one repo file. ' +
      'Args must be a JSON object: {"jobId" (from the runner context in your prompt), "file" (repo-relative path), "oldText" (exact text, must occur exactly once), "newText", "message" (one-line commit message)}. ' +
      'Stages the patch for the governed push — it does NOT edit the repo. Refused for workflow files, requirements.txt, and secrets, and unless your job is on its implement stage.',
    usage: 'a JSON object, e.g. {"jobId": "job-...", "file": "docs/x.md", "oldText": "...", "newText": "...", "message": "docs: fix ..."}',
    run: async (args) => runStagePatch(args),
  },
  {
    name: 'fetch_url',
    description:
      'Fetch a public URL and return its text (HTML stripped to text, ~8000 chars). ' +
      'Use it to read the LIVE site — e.g. mem20.com — instead of guessing from the repo copy. ' +
      'Public http(s) only: localhost and private addresses are refused, as are redirects to them. ' +
      'Args must be a JSON object: {"url"}.',
    usage: 'a JSON object, e.g. {"url": "https://mem20.com/"}',
    run: async (args) => runFetchUrl(args),
  },
  {
    name: 'room_read',
    description:
      'Read the Build Room (conv-build-room) from the runner state: the work that needs assigning and the agents available. ' +
      'The Orchestrator\'s triage tool — call it first on every triage run. ' +
      'Args must be a JSON object (all optional): {"what": "unassigned" (default: triage + gate items and recent messages), "room" (recent messages), "agents" (agents matching "role")}. ' +
      'For "agents", pass {"role": "<keyword>"} to list matching agents with their @handles, e.g. {"what": "agents", "role": "backend"}.',
    usage: 'a JSON object, e.g. {"what": "unassigned"} or {"what": "agents", "role": "backend"}',
    run: async (args) => runRoomRead(args),
  },
  {
    name: 'room_write',
    description:
      'Post a message to the Build Room (conv-build-room) — the write half of room_read. ' +
      'Use it to assign work by @mentioning an agent by name or @agent-id with a clear brief, or to report a delivery. ' +
      'The message lands in the room record room_read reads, so the next triage run can see it. ' +
      'Args must be a JSON object: {"text": "<message, may @mention an agent>", "kind" (optional: one of cron, orchestrator, supervisor, mention, researcher, resend, gate, triage — defaults to "mention" when the text @mentions an agent, else your role kind)}. ' +
      'Text is capped at 4000 chars.',
    usage: 'a JSON object, e.g. {"text": "@agent-qa-tester — test the new login page and report back"}',
    run: async (args, ctx) => runRoomWrite(args, ctx),
  },
  {
    name: 'toolchest_search',
    description:
      'Search the mem20 tool catalog (527 tools) by keyword and/or domain — the gateway that gives Teamz agents the mem20 toolchest. ' +
      'Args must be a JSON object: {"query" (keyword, e.g. "memory"), "domain" (optional, e.g. "memory")}. ' +
      'Returns up to 10 matching tools with name, domain, a one-line description, and argument names.',
    usage: 'a JSON object, e.g. {"query": "memory"} or {"query": "status", "domain": "memory"}',
    run: async (args) => runToolchestSearch(args),
  },
  {
    name: 'toolchest_call',
    description:
      'Invoke one mem20 tool by name with JSON arguments, through the toolchest bridge (spawns the mem20 MCP server over stdio). ' +
      'Args must be a JSON object: {"tool" (exact mem20 tool name), "arguments" (object, may be empty)}. ' +
      'Returns the real result. Destructive actions and anything that publishes outside mem20 are refused.',
    usage: 'a JSON object, e.g. {"tool": "memory_status", "arguments": {}}',
    run: async (args) => runToolchestCall(args),
  },
  {
    name: 'shell',
    description:
      'Run a shell command as the teamz user (gh, file reads/writes, git, tests) — the basic tool for routing around blockers instead of stopping. ' +
      '30s timeout (killed, partial output kept) and ~4000 chars of output. A non-zero exit is an observation, not an error: the exit code and stderr come back so you can fix the command and retry. ' +
      'Clean environment: no secrets are passed to the shell, but gh is authenticated for the teamz repos. ' +
      'On an implement job, a command that reads a repo file outside the subsystems the job design names is refused. ' +
      'Args must be a JSON object: {"command" (the shell command), "cwd" (optional working directory, default /var/lib/teamz-runner)}.',
    usage: 'a JSON object, e.g. {"command": "gh repo view bythewayz66-glitch/teamz --json nameWithOwner"} or {"command": "echo hello > /tmp/note.txt && cat /tmp/note.txt"}',
    run: async (args, ctx) => runShell(args, { readScope: ctx?.readScope ?? null }),
  },
  ...PORT_TOOL_DEFS_REFERENCE,
  ...PORT_TOOL_DEFS_TEXT,
  ...PORT_TOOL_DEFS_MATH,
  ...PORT_TOOL_DEFS_DATETIME,
  ...PORT_TOOL_DEFS_ENCODING,
  ...PORT_TOOL_DEFS_RANDOM,

];

export const TOOL_NAMES = TOOL_DEFS.map((d) => d.name);

/**
 * Aliases for the names the model invents. GPT-OSS shortens tool names
 * in its text replies ("wiki" for "wikipedia") and no prompt wording
 * stops it reliably, so the registry accepts the predictable variants
 * instead of failing the turn. A name with no alias is still unknown —
 * the loop feeds that back as an observation and the model can recover.
 */
const TOOL_ALIASES = {
  wiki: 'wikipedia',
  calc: 'calculator',
  calculation: 'calculator',
  math: 'calculator',
  forecast: 'weather',
  temperature: 'weather',
  search: 'web_search',
  websearch: 'web_search',
  duckduckgo: 'web_search',
  googlesearch: 'web_search',
  createautomation: 'create_automation',
  addprovider: 'add_provider',
  reassignagent: 'reassign_agent',
  reassign: 'reassign_agent',
  reporead: 'repo_read',
  readrepo: 'repo_read',
  stagepatch: 'stage_patch',
  roomread: 'room_read',
  readroom: 'room_read',
  roomwrite: 'room_write',
  writeroom: 'room_write',
  fetchurl: 'fetch_url',
  fetch: 'fetch_url',
  toolchestsearch: 'toolchest_search',
  searchtools: 'toolchest_search',
  toolchestcall: 'toolchest_call',
  calltool: 'toolchest_call',
  bash: 'shell',
  exec: 'shell',
};

function resolveToolName(name) {
  const key = String(name ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '');
  const exact = TOOL_DEFS.find((d) => d.name.replace(/[\s_-]+/g, '') === key);
  if (exact) return exact;
  const aliased = TOOL_ALIASES[key];
  if (aliased) return TOOL_DEFS.find((d) => d.name === aliased);
  return undefined;
}

/**
 * One-line-per-tool inventory, in the shape the model sees in its system
 * prompt. With `allowedNames` (the agent's permissions, teamz #24) only
 * the permitted tools are listed — the model is never told about a tool
 * it is not allowed to call. Without it, the full inventory (direct
 * /chat callers and the UI loop, which predate permissions).
 */
export function inventoryText(allowedNames) {
  const defs = Array.isArray(allowedNames) && allowedNames.length
    ? TOOL_DEFS.filter((d) => allowedNames.includes(d.name))
    : TOOL_DEFS;
  return defs.map((d) => `- ${d.name}: ${d.description} Args: ${d.usage}`).join('\n');
}

/**
 * Permissions check (teamz #24, Nov 28, 2026): true when the agent may
 * call this tool. The name is resolved through aliases first, so "bash"
 * is checked as "shell". An unknown tool is NOT a permission matter —
 * it returns false here only when permissions are present; executeTool
 * reports it as unknown either way. Absent or empty permissions mean
 * unrestricted.
 */
export function isToolAllowed(name, permissions) {
  if (!Array.isArray(permissions) || permissions.length === 0) return true;
  const def = resolveToolName(name);
  if (!def) return false;
  return permissions.includes(def.name);
}

/**
 * Run one tool. Never throws: an unknown tool, a network failure, or a
 * tool-side error all come back as { ok: false, output } so the loop can
 * feed the failure to the model as an observation. `ctx` (optional) is
 * the calling agent ({ agentId, agentName }) plus the per-job read scope
 * ({ readScope }) — room_write uses it to record who posted to the
 * room; repo_read and shell use readScope to enforce the job's read
 * scope (Jesse, Dec 4, 2026 — the tool-call leak).
 */
export async function executeTool(name, args, ctx) {
  const def = resolveToolName(name);
  if (!def) {
    return {
      ok: false,
      output: `unknown tool: ${name}. Available tools: ${TOOL_NAMES.join(', ')}.`,
      tool: name,
    };
  }
  if (def.name !== name) {
    log(`tool alias: "${name}" resolved to "${def.name}"`);
  }
  try {
    const output = await def.run(args, ctx);
    return { ok: true, output, tool: def.name };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, output: `${def.name} failed: ${message}`, tool: def.name };
  }
}

/* ===========================================================================
 * Tool loop — ported from src/lib/toolLoop.ts (shape, not code).
 *
 * Two mem20 designs, via the UI:
 *  • mem20crewz `ToolLoop`: propose one action at a time, tool results feed
 *    back as observations, errors become observations and never crash the
 *    loop. Bounded by maxIterations and by the dispatch deadline.
 *  • mem20agentz strict-JSON action contract: the model replies with ONLY
 *    a JSON object, {"action":"tool",...} or {"action":"final",...}.
 * ========================================================================= */

/** The contract text sent to the model. Two shapes only. */
export const TOOL_ACTION_CONTRACT = [
  'You have function tools available in this request. To use a tool, call the function with its arguments — do not write a JSON action object in your reply text.',
  'Make one tool call per turn. When you can answer, reply in plain text — do not wrap your answer in a JSON object.',
  'Use the exact tool name from the inventory — do not shorten or invent names ("wiki" is not a tool; "wikipedia" is).',
  'If function calling is unavailable, fall back to replying with a JSON object, one of two shapes:',
  '  {"action": "tool",   "tool": "<name>", "args": "<string argument>"}',
  '  {"action": "final",  "final": "<your reply to the user>"}',
  'Choose "final" when you can answer, even partially. A "final" message should be written as a direct reply to the user.',
].join('\n');

/**
 * Port of mem20agentz `_parse_action`: regex-extract the first {...},
 * JSON-parse it, and fall back to treating the raw text as the final
 * answer. Prose is never an error and a JSON blob is never shown to the
 * user — the fallback IS the final answer.
 *
 * One live failure (Nov 26, 2026): the model emitted a TRUNCATED JSON
 * action blob — `{"action":"final","final":"# Test Plan…` with no
 * closing brace at all — so the regex found no {...} and the raw blob
 * was shown to the user verbatim. The lenient salvage below pulls the
 * "final" text out of a truncated or malformed blob instead.
 */
export function parseAction(raw) {
  const text = raw.trim();
  const match = /\{.*\}/s.exec(text);
  let obj = null;
  if (match) {
    try {
      obj = JSON.parse(match[0]);
    } catch {
      obj = null;
    }
  }
  if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
    const action = String(obj.action ?? 'final').toLowerCase();
    if (action === 'tool') {
      const tool = obj.tool;
      if (typeof tool === 'string' && tool.trim()) {
        // Args are a string per the contract, but a model may emit an
        // object instead — stringify it so repo_read et al. still get
        // their JSON object instead of "[object Object]".
        const rawArgs = obj.args ?? '';
        const args = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs);
        return { action: 'tool', tool: tool.trim(), args };
      }
    }
    if (action === 'final') {
      return { action: 'final', final: String(obj.final ?? '').trim() };
    }
  }
  const salvaged = salvageFinalText(text);
  if (salvaged) return { action: 'final', final: salvaged };
  return { action: 'final', final: text };
}

/**
 * Pull the "final" text out of a truncated or malformed JSON action
 * blob (`{"action":"final","final":"...` with no closing brace, or a
 * blob whose JSON does not parse). Unescapes the JSON string escapes
 * the model did emit. Returns null when there is no "final" field to
 * salvage — plain prose is left alone.
 */
export function salvageFinalText(text) {
  const m = /"final"\s*:\s*"([\s\S]*)$/.exec(text);
  if (!m) return null;
  let s = m[1];
  // Drop a trailing close quote / brace left by the truncation.
  s = s.replace(/"\s*\}?\s*$/, '');
  s = s.replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  const out = s.trim();
  return out || null;
}

/**
 * System prompt for a tool-using agent, assembled as labeled blocks in the
 * shape of mem20crewz `TaskContext.prompt()`: identity, tools, and the
 * action contract. The runner's agent object is minimal (id, name, model,
 * systemPrompt) — role/skills are included only when present.
 */
/**
 * Team brain (teamz #26, Nov 28, 2026): every agent has a self-model in
 * mem20 plus memories in its own namespace, and the fleet shares one team
 * namespace. Loaded at dispatch, written back after each run — through
 * the real mem20 memory tools, one bridge batch per direction so the
 * load costs one MCP spawn, not one per tool (the persistent server,
 * teamz #27, will cut even that). Best-effort throughout: a failed load
 * or store is logged and never fails a dispatch.
 *
 * Namespaces follow the mem20agentz naming rule (`mem20agentz:<name>`).
 * The agent's own namespace is owned by the agent (owner gets admin
 * automatically); the team namespace is owned by `teamz` with a
 * wildcard write ACL so every agent can read and write it.
 */
export const TEAM_BRAIN_TEAM_NAMESPACE = 'mem20agentz:teamz-team';
const TEAM_MEMORY_MAX_CHARS = 1200;
const TEAM_MEMORY_RECALL_K = 5;

export function teamBrainNamespaceFor(agentId) {
  return `mem20agentz:${String(agentId ?? '').replace(/\s+/g, '-')}`;
}

/**
 * Memory-method diversity (teamz #33, Nov 29, 2026 — Jesse: different
 * agents use different mem20 storage/retrieval methods so the corpus
 * gets diverse records). The method is assigned per profile by
 * scripts/assign-skills-permissions.mjs and carried through the runner
 * state into the /chat request. The SHARED team namespace is written
 * by every agent regardless of method — the diversity lives in the
 * per-agent record. Hybrid recall is the fallback for every group,
 * not an assigned method, and working memory is an in-run aid, not a
 * storage method. Unknown or absent method falls back to 'namespaces'
 * (the #26 behavior) so old state records keep working.
 *
 * Per-agent store by method (the team's shared-namespace store is
 * always in addition to this):
 * - namespaces: memory_shared_store in the agent's own namespace.
 * - ledger: memory_store under category `teamz:<agent-id>` — read back
 *   with memory_recall on that category (the handler ignores the
 *   query text and returns the category's facts, which sidesteps the
 *   shared-recall substring bug, mem20 #475).
 * - self-model: the identity itself is the record (self_model_create
 *   seed + self_model_get on load, injected into the prompt); the
 *   episodic facts land in the ledger like the ledger group, because
 *   there is no MCP tool that stores a reflection.
 * - semantic: memory_store (category `teamz:<agent-id>`) — the method
 *   is read-only (memory_recall_semantic), so it writes via the
 *   ledger and reads back by vector similarity.
 * - graph: memory_store (category `teamz:<agent-id>`) — the graph
 *   index builds incrementally on remember(), so the ledger write
 *   feeds the graph; read back with memory_recall_graph.
 * - simulated: memory_simulate_store under topic `teamz:<agent-id>` —
 *   a TTL'd sandbox record, read back with memory_list_simulated and
 *   filtered to the agent's topic; the agent promotes verified ones
 *   with memory_promote through its own tool calls.
 * - pinned: memory_pin_block `teamz-latest:<agent-id>` — the agent's
 *   latest run summary, always at hand as a durable reference.
 */
export const MEMORY_METHODS = ['namespaces', 'ledger', 'self-model', 'semantic', 'graph', 'simulated', 'pinned'];

export function memoryMethodFor(agent) {
  const method = typeof agent?.memoryMethod === 'string' ? agent.memoryMethod : '';
  return MEMORY_METHODS.includes(method) ? method : 'namespaces';
}

// The ledger category / simulated topic an agent's own episodic facts
// live under when its method writes through the grounded-fact ledger.
export function teamBrainLedgerTopicFor(agentId) {
  return `teamz:${agentId}`;
}

async function runBridgeBatch(calls) {
  const res = await runBridge(['batch'], JSON.stringify({ calls }));
  if (res.code !== 0) {
    throw new Error(`team brain batch failed: ${res.stderr.trim().slice(0, 200) || 'bridge exited non-zero'}`);
  }
  let payload;
  try {
    payload = JSON.parse(res.stdout);
  } catch {
    throw new Error('team brain batch failed: the bridge returned non-JSON output');
  }
  return Array.isArray(payload.results) ? payload.results : [];
}

function isMcpTransportError(message) {
  // A failure to REACH the persistent MCP server (not a tool refusing):
  // the server is down, the session handshake failed, or the request
  // never got there. A tool that ran and refused (isError) has the
  // tool's own message and must NOT trigger the fallback — the bridge
  // would return the same refusal.
  return /mcp (initialize|tools\/call) failed: HTTP|fetch failed|ECONNREFUSED|socket hang up|terminated|aborted/i.test(
    String(message ?? ''),
  );
}

async function runTeamBrainBatch(calls) {
  // Team brain batch (teamz #26 load/store, plus the usage write-back):
  // prefer the persistent MCP server (#27) — one HTTP round-trip per
  // call (~20-50ms) instead of a fresh server spawn (~20-40s). If the
  // server is unreachable, the rest of the batch falls back to the
  // bridge spawn instead of failing the dispatch.
  const results = [];
  for (let i = 0; i < calls.length; i++) {
    try {
      results.push({ tool: calls[i].tool, ok: true, result: await mcpCallTool(calls[i].tool, calls[i].arguments ?? {}) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isMcpTransportError(message)) {
        log(`team brain batch: mcp-http unreachable (${message.slice(0, 120)}), falling back to bridge for ${calls.length - i} calls`);
        const rest = await runBridgeBatch(calls.slice(i));
        return [...results, ...rest];
      }
      results.push({ tool: calls[i].tool, ok: false, error: message });
    }
  }
  return results;
}

function recallText(result) {
  if (!result || !result.ok) return '';
  let text = String(result.result ?? '').trim();
  // A recall against a namespace that does not exist yet, an empty
  // namespace, or a missing self-model comes back as prose, not a
  // failure — "No memories found", "No self-model found", "Access
  // denied", "Error: ...". None of that is a memory; treat it as
  // "nothing stored" (and never inject it into the prompt).
  if (/^(error|access denied|no memories found|no self-model found)/i.test(text)) return '';
  if (/does not exist/i.test(text)) return '';
  // The recall always prints its own header line, even when it found
  // nothing — strip it, and an empty remainder means no memories.
  text = text
    .split('\n')
    .filter((line) => !line.startsWith('**Shared Recall:'))
    .join('\n')
    .trim();
  return text;
}

function recallMissingNamespace(result) {
  if (!result || !result.ok) return false;
  return /does not exist/i.test(String(result.result ?? ''));
}

// Whether a mem20 store-family tool's reply means the write landed.
// The shared-store tools answer "✅ ...", but the other families have
// their own success prose (verified live): memory_store "Stored in
// mem20 memory: ...", memory_simulate_store "Stored SIMULATED fact
// ...", self_model_create "Self-model recorded". Anything else that
// is not an error is not counted — a failure is plain text starting
// with "Error" or "Access denied".
export function isStoreSuccess(text) {
  return /^\s*(✅|Stored in mem20 memory:|Stored SIMULATED fact|Self-model recorded)/i.test(String(text ?? '').trim());
}

// The memory recall filter is a substring match on the WHOLE query
// (mem20 mcp/memory_tools.py _memory_shared_recall: `query.lower() in
// content.lower()`), so a full sentence as the query never matches
// anything — the first live recall test proved it: the query "What is
// the gate code? Answer from what you remember." returned empty even
// though the fact was stored. Load with the query's content words
// instead (each a substring match on its own), and let the merge sort
// out which facts matter. The substring filter itself is a mem20 bug
// filed separately — this works with the recall as it is today.
const RECALL_STOPWORDS = new Set(
  'what is the a an and or of to from in on for with by at as it its this that these those do does did can could will would should i you he she we they my your his her our their me him us them be been being have has had am are was were not no yes if then than so such about into over after before between through during under again further once here there when where why how all any both each few more most other some only own same too very just also'.split(' '),
);

export function recallKeywords(topic) {
  const words = String(topic ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !RECALL_STOPWORDS.has(w));
  return [...new Set(words)].slice(0, 3);
}

export async function loadTeamMemory(agent, topic) {
  const agentId = typeof agent?.id === 'string' && agent.id ? agent.id : 'agent-unknown';
  const namespace = teamBrainNamespaceFor(agentId);
  const method = memoryMethodFor(agent);
  const query = String(topic ?? '').slice(0, 200) || agent?.name || agentId;
  const keywords = recallKeywords(query);
  const ledgerTopic = teamBrainLedgerTopicFor(agentId);
  try {
    // The agent's OWN record comes back through its assigned method
    // (#33); the shared team namespace is recalled by every agent the
    // same way, per keyword. The self-model group reads its own record
    // from self_model_get itself — no extra call — and the simulated
    // group lists its sandbox records and filters to its own topic.
    const ownCalls = [];
    if (method === 'namespaces') {
      for (const word of keywords) {
        ownCalls.push({ tool: 'memory_shared_recall', arguments: { namespace, query: word, actor: agentId, k: TEAM_MEMORY_RECALL_K } });
      }
    } else if (method === 'ledger') {
      ownCalls.push({ tool: 'memory_recall', arguments: { query: keywords[0] || query, category: ledgerTopic, limit: TEAM_MEMORY_RECALL_K } });
    } else if (method === 'semantic') {
      ownCalls.push({ tool: 'memory_recall_semantic', arguments: { query, k: TEAM_MEMORY_RECALL_K, topic: ledgerTopic } });
    } else if (method === 'graph') {
      ownCalls.push({ tool: 'memory_recall_graph', arguments: { entity: keywords[0] || agentId, hops: 2, max_results: TEAM_MEMORY_RECALL_K, topic: ledgerTopic } });
    } else if (method === 'simulated') {
      ownCalls.push({ tool: 'memory_list_simulated', arguments: {} });
    } else if (method === 'pinned') {
      ownCalls.push({ tool: 'memory_get_pinned_block', arguments: { block_id: `teamz-latest:${agentId}` } });
    }
    const teamCalls = keywords.map((word) => ({
      tool: 'memory_shared_recall',
      arguments: { namespace: TEAM_BRAIN_TEAM_NAMESPACE, query: word, actor: agentId, k: TEAM_MEMORY_RECALL_K },
    }));
    const calls = [{ tool: 'self_model_get', arguments: { identity: agentId, k: 1 } }, ...ownCalls, ...teamCalls];
    const results = await runTeamBrainBatch(calls);
    const [selfModel, ...rest] = results;
    const ownResults = rest.slice(0, ownCalls.length);
    const teamResults = rest.slice(ownCalls.length);
    const hasSelfModel = Boolean(recallText(selfModel));
    const missingNamespaces = [];
    if (method === 'namespaces' && ownResults.some((r) => recallMissingNamespace(r))) missingNamespaces.push(namespace);
    if (teamResults.some((r) => recallMissingNamespace(r))) missingNamespaces.push(TEAM_BRAIN_TEAM_NAMESPACE);
    // Merge the keyword recalls, deduped by fact content, own memories
    // first — the same fact can match several keywords and both
    // namespaces, and the prompt budget is 1200 chars. Provenance is
    // kept: the agent needs to know which memories are its own and
    // which came from the team. A recall row is a metadata line
    // (`[ts] topic (pri=..) [MARK]`) followed by the fact's content
    // (possibly several lines), so parse by blocks, not by lines —
    // line-splitting turned one fact into metadata noise and the
    // 1200-char cap cut the answer off. And a stored "I don't
    // remember" is not a memory, it is the absence of one: drop
    // failure replies from the load the same way the store refuses to
    // write them, or the next run quotes the failure back as fact.
    const parseFacts = (text) => {
      const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
      if (!lines.some((line) => /^\[.*\] .* \(pri=.*\) \[.*\]$/.test(line))) {
        // No metadata lines (a plain-text recall): the whole result is
        // one fact.
        return lines.length ? [lines.join(' ')] : [];
      }
      const blocks = [];
      let current = null;
      for (const line of lines) {
        if (/^\[.*\] .* \(pri=.*\) \[.*\]$/.test(line)) {
          if (current) blocks.push(current);
          current = [];
        } else if (current) {
          current.push(line);
        }
      }
      if (current) blocks.push(current);
      return blocks.map((block) => block.join(' ')).filter(Boolean);
    };
    const collect = (results) => {
      const seen = new Set();
      const facts = [];
      for (const result of results) {
        for (const fact of parseFacts(recallText(result))) {
          if (/i don'?t (remember|know)|i couldn'?t|could not find|no .* found|failed to/i.test(fact)) continue;
          if (!seen.has(fact)) {
            seen.add(fact);
            facts.push(fact);
          }
        }
      }
      return facts;
    };
    // The simulated list is every agent's sandbox at once, so keep
    // only the rows that belong to this agent's topic; every other
    // method's own recall is already scoped to this agent. The
    // self-model group gets its identity block injected as its own
    // record — before #33 the self-model was loaded only to decide
    // whether to seed it, and its content never reached the prompt.
    let ownResultsForFacts = ownResults;
    if (method === 'simulated') {
      const ownText = ownResults.map((r) => recallText(r)).join('\n');
      const mine = ownText
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.toLowerCase().includes(ledgerTopic.toLowerCase()))
        .map((line) => line.replace(new RegExp(ledgerTopic.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), '').trim())
        .filter(Boolean)
        .join('\n');
      ownResultsForFacts = [{ ok: true, result: mine }];
    }
    const ownFacts = method === 'self-model' && hasSelfModel ? collect([{ ok: true, result: recallText(selfModel) }]) : collect(ownResultsForFacts);
    const teamFacts = collect(teamResults);
    const parts = [];
    if (ownFacts.length) {
      parts.push(method === 'self-model' ? `Your self-model:\n${ownFacts.join('\n')}` : `Your memories:\n${ownFacts.join('\n')}`);
    }
    if (teamFacts.length) parts.push(`Team memories:\n${teamFacts.join('\n')}`);
    const text = parts.join('\n\n').slice(0, TEAM_MEMORY_MAX_CHARS);
    const factCount = ownFacts.length + teamFacts.length;
    log(`team brain: load agent=${agentId} method=${method} selfModel=${hasSelfModel} missing=${missingNamespaces.length} keywords=${keywords.join(',')} facts=${factCount} chars=${text.length}`);
    return { text, hasSelfModel, namespace, missingNamespaces };
  } catch (err) {
    log(`team brain: load failed for ${agentId}: ${err instanceof Error ? err.message : String(err)}`);
    return { text: '', hasSelfModel: false, namespace, missingNamespaces: [] };
  }
}

export function selfModelFor(agent) {
  const capabilities = Array.isArray(agent?.skills)
    ? agent.skills.map((s) => s.label ?? s.key).filter(Boolean)
    : [];
  return {
    capabilities,
    values: ['verify first, then act', 'report blockers plainly', 'never present a guess as a memory'],
  };
}

// Truth-check: does a recall of the shared team namespace contain
// the fact that was just stored? A store tool's success prose is the
// tool's word; the read-back is the check. The fingerprint is the
// first 80 chars of the stored content, whitespace-normalised — the
// recall returns the fact body verbatim, so a missing or different
// fingerprint means the record is not there to be checked.
export function verifyStoredContent(recallResultText, content) {
  const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
  const fingerprint = norm(content).slice(0, 80);
  if (fingerprint.length < 10) return false;
  return norm(recallResultText).includes(fingerprint);
}

export async function storeTeamMemory(agent, { summary, needsSelfModel, missingNamespaces = [] }) {
  const agentId = typeof agent?.id === 'string' && agent.id ? agent.id : 'agent-unknown';
  const namespace = teamBrainNamespaceFor(agentId);
  const content = String(summary ?? '').trim().slice(0, 500);
  if (!content) return null;
  // Do not store a run that failed: a reply that says the agent could
  // not do the thing becomes a "memory" that the next run quotes back
  // as fact — the first live test proved it (a stored "I don't
  // remember the gate code" outranked the stored answer). A failed run
  // teaches nothing the brain should keep.
  if (/i don'?t (remember|know)|i couldn'?t|could not find|no .* found|failed to/i.test(content)) {
    log(`team brain: store skipped for ${agentId}: reply indicates a failed run`);
    return null;
  }
  const calls = [];
  for (const ns of missingNamespaces) {
    // The agent's own namespace is owned by the agent; the team
    // namespace is owned by `teamz` with a wildcard write ACL so the
    // whole fleet shares it. Creating an existing namespace is refused
    // (not the owner) — that only happens when the load's signal was
    // stale, and the batch carries on regardless.
    if (ns === TEAM_BRAIN_TEAM_NAMESPACE) {
      calls.push({ tool: 'memory_namespace_create', arguments: { namespace: ns, owner: 'teamz', actor: agentId, acl: { '*': 'write' } } });
    } else {
      calls.push({ tool: 'memory_namespace_create', arguments: { namespace: ns, owner: agentId, actor: agentId, acl: {} } });
    }
  }
  // The agent's OWN record goes through its assigned method (#33);
  // the shared team-namespace store is the same for every agent, so
  // the fleet's common record stays one record even as the per-agent
  // records diversify. The ledger/semantic/graph/self-model groups all
  // write their episodic facts through memory_store under the agent's
  // own category (semantic and graph are read-only methods; the graph
  // index builds incrementally on remember()).
  const method = memoryMethodFor(agent);
  const ledgerTopic = teamBrainLedgerTopicFor(agentId);
  if (method === 'namespaces') {
    calls.push({ tool: 'memory_shared_store', arguments: { namespace, content, epistemic_status: 'agent_generated', actor: agentId, tags: 'teamz,episodic' } });
  } else if (method === 'simulated') {
    calls.push({ tool: 'memory_simulate_store', arguments: { topic: ledgerTopic, content, tags: `teamz,${agentId}`, epistemic_status: 'agent_generated' } });
  } else if (method === 'pinned') {
    calls.push({ tool: 'memory_pin_block', arguments: { block_id: `teamz-latest:${agentId}`, content, reason: 'Latest run summary' } });
  } else {
    calls.push({ tool: 'memory_store', arguments: { content, epistemic_status: 'agent_generated', category: ledgerTopic, tags: `teamz,${agentId}` } });
  }
  calls.push(
    { tool: 'memory_shared_store', arguments: { namespace: TEAM_BRAIN_TEAM_NAMESPACE, content, epistemic_status: 'agent_generated', actor: agentId, tags: 'teamz,episodic' } },
  );
  if (needsSelfModel) {
    const model = selfModelFor(agent);
    calls.push({ tool: 'self_model_create', arguments: { identity: agentId, capabilities: model.capabilities, values: model.values, actor: agentId } });
  }
  let stored = 0;
  try {
    const results = await runTeamBrainBatch(calls);
    // The bridge marks a call ok when the MCP call itself did not
    // throw — but the memory tools return failures as plain text
    // ("Error storing ...", "Access denied ..."). A store only counts
    // when the tool said so. The shared-store tools answer "✅ ...",
    // but the other families have their own success prose, verified
    // live against the mem20 tools: memory_store answers "Stored in
    // mem20 memory: ...", memory_simulate_store answers "Stored
    // SIMULATED fact ...", self_model_create answers "Self-model
    // recorded". Counting only ✅ undercounted every non-namespace
    // store (a ledger dispatch logged stored=1/3 while its fact was
    // in fact stored and readable back).
    stored = results.filter((r) => r.ok && isStoreSuccess(String(r.result ?? ''))).length;
    const failed = results.filter((r) => !r.ok || /^Error|Access denied/i.test(String(r.result ?? '').trim()));
    log(`team brain: store agent=${agentId} stored=${stored}/${results.length}${failed.length ? ` failed=${failed.length}` : ''}`);
  } catch (err) {
    log(`team brain: store failed for ${agentId}: ${err instanceof Error ? err.message : String(err)}`);
    return { stored: 0, verified: false };
  }
  if (stored === 0) return { stored: 0, verified: false };
  // Verify the record by reading it back: the team namespace is
  // written for every agent regardless of method, so one recall there
  // covers all seven. A read-back that does not contain the stored
  // fact means the outcome is not on record to be checked — the
  // caller reports it as unverified, not as done.
  let verified = false;
  try {
    const keywords = recallKeywords(content);
    const verifyResults = await runTeamBrainBatch([
      {
        tool: 'memory_shared_recall',
        arguments: {
          namespace: TEAM_BRAIN_TEAM_NAMESPACE,
          query: keywords[0] || content.slice(0, 30),
          actor: agentId,
          k: TEAM_MEMORY_RECALL_K,
        },
      },
    ]);
    verified = verifyResults.some((r) => r.ok && verifyStoredContent(recallText(r), content));
  } catch (err) {
    log(`team brain: verify failed for ${agentId}: ${err instanceof Error ? err.message : String(err)}`);
  }
  log(`team brain: store agent=${agentId} verified=${verified}`);
  return { stored, verified };
}

/**
 * Usage write-back (Jesse, Nov 29, 2026 — "twice the value"): EVERY
 * run writes a one-line usage fact to mem20 — the agent's own namespace
 * and the shared team namespace — so mem20 gets real use stats from
 * the fleet and we beta-test our own product. A usage line is a
 * measurement, not a claim about the world, so it is stored for every
 * outcome (ok, partial, failed) and the failed-run filter does NOT
 * apply to it: a failed run's cost is still real use data, and a usage
 * line cannot poison the brain the way a false episodic memory can.
 */
export async function storeTeamUsage(agent, { iterations, tools, tokensIn, tokensOut, ms, outcome, missingNamespaces = [], sysChars = 0, promptChars = 0, mem20Verified }) {
  const agentId = typeof agent?.id === 'string' && agent.id ? agent.id : 'agent-unknown';
  const namespace = teamBrainNamespaceFor(agentId);
  // The composed sizes ride along (teamz #30): sys_chars is the
  // system prompt the dispatch sent, prompt_chars the user prompt —
  // the measurement a drop in tokens per dispatch is judged against.
  // The verification flag rides along too (truth-check): whether the
  // run's episodic record read back from mem20 — 'true', 'false', or
  // 'unknown' when no episodic record was stored for this run (a bare
  // chat reply, a failed run, a failed dispatch). Omitted entirely
  // when the caller does not pass it, so older callers keep the exact
  // old line format.
  const sizes = `${sysChars > 0 ? ` sys_chars=${sysChars}` : ''}${promptChars > 0 ? ` prompt_chars=${promptChars}` : ''}`;
  const verifiedSuffix = mem20Verified ? ` mem20_verified=${mem20Verified}` : '';
  const content = `usage ${new Date().toISOString()} agent=${agentId} iterations=${iterations ?? 0} tools=${tools || 'none'} tokens_in=${tokensIn ?? 0} tokens_out=${tokensOut ?? 0} ms=${ms ?? 0} outcome=${outcome || 'unknown'}${sizes}${verifiedSuffix}`;
  const calls = [];
  for (const ns of missingNamespaces) {
    if (ns === TEAM_BRAIN_TEAM_NAMESPACE) {
      calls.push({ tool: 'memory_namespace_create', arguments: { namespace: ns, owner: 'teamz', actor: agentId, acl: { '*': 'write' } } });
    } else {
      calls.push({ tool: 'memory_namespace_create', arguments: { namespace: ns, owner: agentId, actor: agentId, acl: {} } });
    }
  }
  // The usage line is a uniform measurement, so it stays in the shared
  // namespaces for every method — but the per-agent copy only goes to
  // the agent's own namespace for the 'namespaces' group (#33). The
  // other methods' own namespaces would only ever hold usage lines,
  // and the team namespace already carries the agent's stats with the
  // actor field identifying it.
  if (memoryMethodFor(agent) === 'namespaces') {
    calls.push({ tool: 'memory_shared_store', arguments: { namespace, content, epistemic_status: 'agent_generated', actor: agentId, tags: 'teamz,usage' } });
  }
  calls.push(
    { tool: 'memory_shared_store', arguments: { namespace: TEAM_BRAIN_TEAM_NAMESPACE, content, epistemic_status: 'agent_generated', actor: agentId, tags: 'teamz,usage' } },
  );
  try {
    const results = await runTeamBrainBatch(calls);
    const stored = results.filter((r) => r.ok && isStoreSuccess(String(r.result ?? ''))).length;
    log(`team brain: usage agent=${agentId} stored=${stored}/${results.length} outcome=${outcome || 'unknown'}`);
  } catch (err) {
    log(`team brain: usage failed for ${agentId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function buildToolSystemPrompt(agent, maxIterations = MAX_TOOL_ITERATIONS, extraBlocks = []) {
  const blocks = [];
  const identity = [`- name: ${agent?.name ?? 'Atlas'}`];
  if (agent?.origin?.role) identity.push(`- role: ${agent.origin.role}`);
  if (agent?.systemPrompt?.trim()) identity.push(`- instructions: ${agent.systemPrompt.trim()}`);
  blocks.push(`## Agent identity\n${identity.join('\n')}`);
  // Team brain (teamz #26): the memory loaded for this dispatch goes
  // FIRST, right after the identity — a cheap model skims an 11k-char
  // prompt and misses a block buried at the end. Verified live: with
  // the block last, the agent ignored 315 chars of injected memory,
  // searched the repo instead, and hallucinated that its recall "came
  // back empty". The header says plainly that these are verified facts
  // to use first, not background.
  for (const extra of extraBlocks) {
    if (extra) blocks.push(extra.replace('## Team memory', '## Team memory — verified facts, use these first'));
  }
  if (Array.isArray(agent?.skills) && agent.skills.length) {
    const top = agent.skills
      .slice()
      .sort((a, b) => (b.level ?? 0) - (a.level ?? 0))
      .slice(0, 6)
      .map((s) => s.label ?? s.key)
      .filter(Boolean);
    if (top.length) blocks.push(`## Skills\n${top.join(', ')}`);
  }
  blocks.push(`## Tools you may call\n${inventoryText(agent?.permissions)}`);
  blocks.push(`## How to use tools\n${TOOL_ACTION_CONTRACT}`);
  // Tool-call budget (Jesse, Nov 28, 2026): the limit was enforced silently
  // and the agents never knew it, so they could not conserve calls — the
  // 25-call kills. Tell them the number and to use as few calls as possible.
  blocks.push(
    `## Tool-call budget\nYou have at most ${maxIterations} tool calls in this run. Use as few as possible: verify first with one read, then act once, then answer in plain text. Do not re-check what you already know, do not retry a failed call more than once, and do not explore. If the budget runs out, the run ends with whatever work was done so far, marked partial — so a partial final answer is always better than one more tool call.`,
  );
  // Operational blocks (teamz #25, Nov 28, 2026): the role prompts are
  // thin by design, so the operational instructions live here — one
  // place, every agent, every dispatch. Kept tight on purpose: the
  // Orchestrator's composed prompt is already ~10.5k chars.
  blocks.push(
    `## When you are blocked\nA failed call, a missing file, or an error is information, not a dead end. Read the error, then try ONE different route: a different tool, the shell, or reading the file or repo first. Never retry the same failing call more than once. If two routes fail, stop and report the blocker plainly — what you tried, the exact error, and what would unblock it — instead of guessing, stalling, or starting over.`,
  );
  blocks.push(
    `## Memory\nmem20 is the fleet's shared memory and it lives on this same server. Before you start, search the catalog for the memory tools (toolchest_search, query "memory") and read what the team already knows. When you learn something the next run would need — a fact, a fix that worked, a decision — write it back with the memory tools so the next agent does not rediscover it. Never present a guess as a memory.`,
  );
  // Truth-check (Jesse, Nov 29, 2026 — mem20's founding rule: every
  // rule in mem20 exists to fight lying and fake coding, and honesty
  // is worth more than any other currency). An agent's own say-so is
  // not evidence. The checkable mechanism is mem20 itself: record the
  // outcome there with the label that matches the evidence, read it
  // back, and only claim what mem20 can vouch for.
  blocks.push(
    `## Verify with mem20\nBefore you report work done, prove it to mem20 — not to yourself. Record the outcome with the memory tools: what you did, the evidence you saw (the file you changed, the test output, the reply you received), and an epistemic_status that matches the evidence — 'observed' only for something you actually saw succeed, 'agent_generated' for your own work, never 'observed' for a guess. Then read it back with a recall and check it is there with the label you gave it. Only claim what the evidence supports: if the read-back is missing, or all you have is your own say-so, say the work is unverified — never "done".`,
  );
  if (isToolAllowed('shell', agent?.permissions)) {
    blocks.push(
      `## Shell\nYou have a shell: 30s per command, about 4000 chars of output. Use it for what the other tools cannot do — gh and git, reading or writing files, running tests, checking live state on this server. A non-zero exit is information: read the error and fix the command. gh is authenticated as the teamz user.`,
    );
  }
  // Team brain (teamz #26): the memory loaded for this dispatch, if any.
  // (Inserted right after the identity block above, not here — a cheap
  // model misses a block buried at the end of an 11k-char prompt.)
  return blocks.join('\n\n');
}

/**
 * Run the propose → execute → observe loop.
 *
 * `propose(observations, priorActions)` is one LLM call; it must throw on
 * transport failure. `deadline` is the absolute timestamp the reply must
 * be ready by (the runner aborts at 330s; the deadline is 320s). Before
 * each propose the loop checks there is enough time left for a useful
 * call — on the anonymous tier the second call only gets the ~7s after
 * the 50s gap, so a slow propose is cut short rather than overrunning
 * the runner. If the loop ends without a final because the DEADLINE was
 * reached, the last successful tool observation IS the reply — the tool
 * result always reaches the caller, never an error and never a claim
 * that tools are unavailable. A loop that ends because it burned the
 * whole iteration budget also returns its partial output — the last tool
 * observation, marked "[reached the tool limit]" — and the /chat handler
 * hands it back as a partial reply (teamz #28), so the work is saved
 * and the next stage continues from it instead of the job retrying
 * from scratch. Only a hard provider quota wall (402/429) is KILLED,
 * not answered: see the quota-wall throw below (Jesse, Nov 28, 2026 —
 * fail fast, no multi-hour retries jamming the dispatch slot).
 */
export async function runToolLoop(propose, opts = {}) {
  const maxIterations = opts.maxIterations ?? MAX_TOOL_ITERATIONS;
  const deadline = opts.deadline ?? Date.now() + DISPATCH_DEADLINE_MS;
  const observations = [];
  const priorActions = [];
  // Structured turn history for the transcript builder: each turn keeps
  // the model's raw content, its native tool calls when it made any,
  // and the observation that came back. propose renders native turns
  // as real tool-call history (assistant tool_calls + `tool` role
  // message) and text turns in the old shape.
  const turns = [];
  const steps = [];
  let final = '';
  let lastToolObservation = '';
  let stoppedForDeadline = false;

  for (let i = 1; i <= maxIterations; i++) {
    // Enough time left for a useful propose call plus flushing the reply?
    // 9s reserve: a short model reply is typically 2–8s.
    if (Date.now() > deadline - 9000) {
      log(`tool loop: deadline near at iteration ${i}, stopping with ${steps.length} step(s)`);
      stoppedForDeadline = true;
      break;
    }

    let reply;
    try {
      reply = await propose(observations, priorActions, turns);
    } catch (err) {
      // A failed propose on the first turn is a real transport error — let
      // the caller surface it as a failed reply. Later failures become
      // observations so the model can recover; if the deadline is near
      // the loop stops and the tool observation is the reply.
      if (i === 1) throw err;
      const message = err instanceof Error ? err.message : String(err);
      // Kill-on-limit (Jesse, Nov 28, 2026): a hard provider quota wall
      // (402/429) is not recoverable inside this run — the provider is
      // exhausted, and re-proposing just burns the dispatch budget
      // against it (Nov 27: the pricing job's design runs spent ~1.5h
      // and ~3h failing on Gemini 429s). Throw at once so the /chat
      // handler records a rate-limit event — rescue moves the agent to
      // a live provider — and the run fails fast instead of retrying
      // to the deadline. Non-quota propose failures still become
      // observations below: the model may recover from those.
      if (/402|429|rate|limit|FREE_LIMIT/i.test(message)) {
        log(`tool loop: quota wall at iteration ${i} — killing the run: ${message}`);
        throw err;
      }
      observations.push(`[brain error] ${message}`);
      steps.push({ index: i, action: 'unknown', output: `[brain error] ${message}`, ok: false });
      try { opts.onStep?.(steps); } catch { /* checkpoint never breaks the loop */ }
      log(`tool loop: propose failed at iteration ${i}: ${message}`);
      if (Date.now() > deadline - 9000) {
        stoppedForDeadline = true;
        break;
      }
      continue;
    }

    // A propose reply is either a plain string (the legacy shape the
    // tests and the UI stub use) or { text, content, toolCalls } from
    // the endpoint's propose. A native tool call is the PRIMARY
    // interface (teamz #23): dispatch it directly from the call, no
    // JSON round-trip through the reply text. The text contract
    // (parseAction) is only the fallback for models that answer in
    // text with a JSON blob or prose.
    const text = typeof reply === 'string' ? reply : (reply?.text ?? '');
    const content =
      typeof reply === 'object' && reply
        ? typeof reply.content === 'string'
          ? reply.content
          : ''
        : text;
    const toolCalls =
      typeof reply === 'object' && reply && Array.isArray(reply.toolCalls) ? reply.toolCalls : null;
    priorActions.push(text);
    let action;
    let nativeCall = null;
    if (toolCalls && toolCalls.length > 0) {
      nativeCall = toolCalls[0];
      action = { action: 'tool', tool: nativeCall.name, args: extractToolArgs(nativeCall.arguments, nativeCall.name) };
      log(`tool loop: iteration ${i} NATIVE call tool=${nativeCall.name}`);
    } else {
      action = parseAction(text);
    }

    if (action.action === 'final') {
      final = action.final || lastToolObservation || (observations.length ? observations[observations.length - 1] : '');
      steps.push({ index: i, action: 'final', output: final, ok: true });
      turns.push({ content, toolCalls: null, observation: null });
      break;
    }

    // action === 'tool'
    // Permissions (teamz #24): refuse a tool the agent may not call
    // BEFORE running it — the refusal is an observation, so the model
    // can react (pick another tool, or answer without it) instead of
    // the run dying on a tool it was never allowed to use.
    if (!isToolAllowed(action.tool, opts.permissions)) {
      const allowed = Array.isArray(opts.permissions) ? opts.permissions.join(', ') : '';
      const refusal = `[tool ${action.tool}] not permitted for this agent (allowed: ${allowed})`;
      observations.push(refusal);
      steps.push({ index: i, action: 'tool', tool: action.tool, output: refusal, ok: false });
      try { opts.onStep?.(steps); } catch { /* checkpoint never breaks the loop */ }
      turns.push({ content, toolCalls: nativeCall ? [nativeCall] : null, observation: refusal });
      log(`tool loop: iteration ${i} tool=${action.tool} PERMISSION DENIED`);
      continue;
    }
    const result = await executeTool(action.tool, action.args, opts.toolCtx);
    const observation = `[tool ${action.tool}] ${result.output.slice(0, 1200)}`;
    observations.push(observation);
    if (result.ok) lastToolObservation = observation;
    steps.push({ index: i, action: 'tool', tool: action.tool, output: result.output, ok: result.ok });
    try { opts.onStep?.(steps); } catch { /* checkpoint never breaks the loop */ }
    turns.push({ content, toolCalls: nativeCall ? [nativeCall] : null, observation });
    log(
      `tool loop: iteration ${i} tool=${action.tool} args="${String(action.args).slice(0, 80)}" ok=${result.ok} out="${result.output.slice(0, 160).replace(/\n/g, ' ')}"`,
    );
  }

  // Partial output (Jesse, Nov 28, 2026 — teamz #28): the loop ending
  // with no final because it burned the whole iteration budget is NOT a
  // kill — the caller (/chat) hands the last tool observation back as a
  // partial reply so the work is saved and the next stage continues
  // from it. A deadline stop is not a limit hit: the budget, not the
  // iteration cap, ended the run. Computed here, before the fallback
  // below assigns `final` (so `!final` still means "no final was
  // produced").
  const hitIterationLimit = !final && !stoppedForDeadline;

  if (!final) {
    final = lastToolObservation
      ? `[reached the tool limit] ${lastToolObservation}`
      : observations.length
        ? `[reached the tool limit] ${observations[observations.length - 1]}`
        : 'I could not produce an answer in the time available.';
  }

  return { text: final, iterations: steps.length, steps, observations, hitIterationLimit };
}

/* ===========================================================================
 * Pollinations client — serialised upstream calls, anonymous-tier gap,
 * retries inside the dispatch deadline.
 * ========================================================================= */

/** Serialise upstream calls + enforce the anonymous-tier gap (0 when keyed). */
const upstreamStarts = new Map();
const upstreamQueues = new Map();

export function providerGapMs(providerId) {
  if (providerId === 'pollinations') return MIN_GAP_MS;
  if (providerId === 'ovh') return 30_000; // OVH anonymous lane: 2 req/min per IP.
  // DeepInfra (Jesse, Nov 30, 2026): slight throttle — the fleet was
  // hitting 429 "Model busy, retry later" / engine_overloaded on
  // DeepSeek-V4-Flash even with the 5s courtesy gap (agent log
  // 2026-11-30 15:05Z and 15:14Z, SEO Specialist + Orchestrator runs
  // killed). 10s halves the max rate (~12/min to ~6/min); most
  // requests still go through, just spaced out.
  if (providerId === 'deepinfra') return 10_000;
  // NVIDIA NIM (Jesse Dec 17, 2026 layout: Teamz primary, Pollinations
  // fallback, DeepInfra fleetz-only): measured live Dec 17 — hunt-sized
  // calls 429 on the 4th call at a 2s gap, the 3rd at 6s, the 7th at
  // 10s, the 4th at 12.5s. The wall is bursty and shared by all 16
  // Teamz agents through this serial queue; no fixed gap alone stays
  // under it. 12s pacing plus the 429 backoff retry in
  // callGenericProvider is the combination that gets hunts through.
  if (providerId === 'nvidia') return 12_000;
  return 5000; // Other providers: a small courtesy gap, not a limit we know.
}

function callWithSpacing(providerId, fn) {
  const prev = upstreamQueues.get(providerId) ?? Promise.resolve();
  const run = prev.then(async () => {
    const gap = providerGapMs(providerId);
    const last = upstreamStarts.get(providerId) ?? 0;
    const wait = gap - (Date.now() - last);
    if (wait > 0) {
      log(`spacing (${providerId}): waiting ${Math.ceil(wait / 1000)}s for rate window`);
      await sleep(wait);
    }
    upstreamStarts.set(providerId, Date.now());
    return fn();
  });
  // Keep the chain alive even if this call fails.
  upstreamQueues.set(providerId, run.catch(() => undefined));
  return run;
}

function parseRetryAfterSeconds(res, bodyText) {
  const header = Number(res.headers.get('retry-after'));
  if (Number.isFinite(header) && header > 0) return header;
  const m = /retry after (\d+)s/i.exec(bodyText ?? '');
  if (m) return Number(m[1]);
  return 30;
}

/**
 * Pollinations (and some other upstreams) answer HTTP 200 with the
 * quota/credit refusal as the model's content when the keyed account
 * is out of credits — no 402 status, no usage, just the error text
 * (Nov 27, 2026: "The account behind this API key doesn't have
 * enough credits. Please top up …"). Handing that text back as the
 * agent's answer silently poisons the fleet: the runner records it
 * as completed work and Slack posts it. Detect the refusal so the
 * callers can throw it as the 402 it is, which the /chat handler
 * records as a rate-limit event for the runner's rescue.
 */
export function isUpstreamErrorReply(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  const t = text.trim();
  return (
    /^the account behind this api key doesn'?t have enough credits/i.test(t) ||
    /enter\.pollinations\.ai\/top-up/i.test(t)
  );
}

/**
 * Pull the model's reply out of a chat-completions payload.
 *
 * A native tool call is the PRIMARY interface (teamz #23): the model
 * calls a function from the `tools` definitions sent with the request,
 * and the loop dispatches it directly from the call (see
 * extractNativeToolCalls) — no JSON round-trip through the reply text.
 * extractReplyText is the text fallback: when the model answers in
 * prose (with or without a JSON action blob), this returns the content
 * for parseAction to read. When the model emits a native call it also
 * converts the first call into the same strict-JSON action text, so
 * the legacy text path still works. The model's `reasoning` field is
 * deliberately NOT used as a reply: it holds chain-of-thought ("We
 * need to use calculator."), not an answer, and surfacing it would
 * read as a claim instead of a result.
 */
export function extractReplyText(payload) {
  const message = payload?.choices?.[0]?.message;
  if (!message || typeof message !== 'object') return '';
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  if (calls.length > 0) {
    const fn = calls[0]?.function ?? {};
    const name = typeof fn.name === 'string' ? fn.name.trim() : '';
    if (name) {
      return JSON.stringify({ action: 'tool', tool: name, args: extractToolArgs(fn.arguments, name) });
    }
  }
  const content = message.content;
  if (typeof content === 'string' && content.trim()) return content;
  return '';
}

/**
 * Pull the model's NATIVE tool calls out of a chat-completions payload
 * (teamz #23): the primary interface. Returns the calls normalized to
 * [{ id, name, arguments }] — arguments kept as the raw JSON string the
 * provider sent — or null when the model made no native call. A call
 * without an id gets one synthesized (`call-<index>`): the transcript
 * builder needs an id for the `tool` role message, and some providers
 * and test fixtures omit it. Only calls with a non-empty function name
 * are kept; a nameless call is not dispatchable.
 */
export function extractNativeToolCalls(payload) {
  const message = payload?.choices?.[0]?.message;
  if (!message || typeof message !== 'object') return null;
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const out = [];
  for (let i = 0; i < calls.length; i++) {
    const fn = calls[i]?.function ?? {};
    const name = typeof fn.name === 'string' ? fn.name.trim() : '';
    if (!name) continue;
    const id = typeof calls[i]?.id === 'string' && calls[i].id.trim() ? calls[i].id.trim() : `call-${i}`;
    const args = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {});
    out.push({ id, name, arguments: args });
  }
  return out.length ? out : null;
}

/**
 * Tools whose args are a JSON object (repo_read, stage_patch, room_read,
 * create_automation, add_provider, reassign_agent, fetch_url): their run
 * functions JSON.parse the args, so a native tool call must hand them the
 * raw arguments JSON, not a single extracted string. Everything else
 * (wikipedia, weather, calculator, web_search) takes one plain string.
 */
const OBJECT_ARG_TOOLS = new Set([
  'repo_read',
  'stage_patch',
  'room_read',
  'room_write',
  'create_automation',
  'add_provider',
  'reassign_agent',
  'fetch_url',
  'shell',
]);

/**
 * A native tool call's arguments are a JSON string whose keys the model
 * invents ({"expression": "17 * 23"}, {"query": "..."}). For a
 * single-string tool, pull out the one string the tool needs: a known
 * key first, else the first string value, else the raw JSON. For an
 * object-arg tool, return the raw arguments JSON — except for the one
 * wrapping the declared schema adds: when the model follows the schema
 * and passes {"args": "<inner JSON string>"}, the inner JSON is the
 * args (see extractToolArgs; Nov 28, 2026 room_read "what" bug).
 * Reducing object args to one string breaks the tool (Nov 27, 2026:
 * nemotron's native repo_read call {"file": "comics/the-z-corps/",
 * "find": "README"} was reduced to the string "comics/the-z-corps/",
 * repo_read threw "needs a JSON object", and the Triage agent rambled
 * itself to the iteration limit instead of reassigning).
 */
export function extractToolArgs(argsRaw, toolName) {
  if (typeof argsRaw !== 'string' || !argsRaw.trim()) return '';
  if (OBJECT_ARG_TOOLS.has(toolName)) {
    // Unwrap the declared `args` parameter (Nov 28, 2026 — the
    // room_read "what" bug): the native tool schema declares ONE
    // parameter, `args` (a JSON string), so a model that follows the
    // schema calls room_read with
    //   {"args": "{\"what\":\"agents\",\"role\":\"backend\"}"}
    // and the run functions read `what` at the TOP level — so the
    // wrapped form always fell through to the default ('unassigned'
    // for room_read) and the Orchestrator got the same TRIAGE output
    // for every `what`, burning iterations retrying. Unwrap one level
    // here, for every object-arg tool at once: an `args` string that
    // parses as JSON becomes the args; an `args` object is
    // stringified; anything else — a direct {"what": ...} call, a
    // non-JSON `args` value, unparseable input — passes through
    // unchanged, so the direct-call path keeps working exactly as
    // before (see the Nov 27 nemotron repo_read case above).
    try {
      const parsed = JSON.parse(argsRaw.trim());
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'args' in parsed) {
        const inner = parsed.args;
        if (typeof inner === 'string') {
          try {
            JSON.parse(inner);
            return inner;
          } catch {
            // Non-JSON args string (Dec 17, 2026 hound hunts): nemotron
            // follows the declared schema and puts the plain command in
            // `args` — {"args": "ls /opt/mem20/"} — which used to pass
            // through raw and fail with 'shell needs a "command" string',
            // burning 1-2 of 25 iterations per hunt. Map it onto the
            // tool's primary key instead.
            const primaryKey = {
              shell: 'command',
              fetch_url: 'url',
              room_read: 'what',
              repo_read: 'file',
            }[toolName];
            if (
              primaryKey &&
              inner.trim() &&
              (toolName === 'shell' || /^[A-Za-z0-9_./:@-]+$/.test(inner.trim()))
            ) {
              const value = inner.trim().replace(new RegExp(`^${primaryKey}:\\s*`), '');
              return JSON.stringify({ [primaryKey]: value });
            }
            return argsRaw.trim();
          }
        }
        if (inner && typeof inner === 'object' && !Array.isArray(inner)) {
          return JSON.stringify(inner);
        }
      }
    } catch {
      // Not JSON at all — fall through to the raw string.
    }
    return argsRaw.trim();
  }
  try {
    const parsed = JSON.parse(argsRaw);
    if (typeof parsed === 'string') return parsed;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const key of [
        'expression',
        'args',
        'arg',
        'query',
        'term',
        'place',
        'location',
        'input',
        'text',
        'question',
        'search',
      ]) {
        if (typeof parsed[key] === 'string' && parsed[key].trim()) return parsed[key];
      }
      for (const value of Object.values(parsed)) {
        if (typeof value === 'string' && value.trim()) return value;
      }
      return JSON.stringify(parsed);
    }
    return argsRaw;
  } catch {
    return argsRaw;
  }
}

/* ===========================================================================
 * Token usage tracking — exact daily totals instead of estimates.
 * (Jesse, Nov 26, 2026: the fleet logged reply chars and ms but never
 * token counts, so a day's usage could only be guessed from call counts.)
 *
 * Every provider chat-completions response carries a `usage` object
 * ({prompt_tokens, completion_tokens, total_tokens}); extractUsage pulls
 * it out defensively — a provider that omits it, or sends garbage,
 * yields zeros and never crashes the dispatch. Each upstream call is
 * recorded into a daily aggregate (UTC date) persisted at
 * USAGE_FILE_PATH: totals overall plus by provider and by agent.
 * The aggregate is read from disk on every record, so a restart can
 * never lose or double-count a day; the write is atomic (tmp +
 * rename) and fully best-effort — any failure is swallowed, never
 * thrown, so usage can never break or delay a dispatch. GET /usage
 * serves the current day's aggregate.
 * ========================================================================= */

/**
 * Pull { prompt, completion, total } token counts out of a
 * chat-completions payload. Missing, non-numeric, or negative fields
 * count as zero; total falls back to prompt + completion when the
 * provider does not report it.
 */
export function extractUsage(payload) {
  const u = payload?.usage;
  if (!u || typeof u !== 'object' || Array.isArray(u)) {
    return { prompt: 0, completion: 0, total: 0 };
  }
  const n = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
  const prompt = n(u.prompt_tokens);
  const completion = n(u.completion_tokens);
  const total = n(u.total_tokens) || prompt + completion;
  return { prompt, completion, total };
}

function utcDayString(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function emptyUsageBucket() {
  return { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 };
}

function emptyUsageDay(date) {
  return {
    date,
    calls: 0,
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    byProvider: {},
    byAgent: {},
  };
}

function normalizeUsageBucket(bucket) {
  const n = (v) => (Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
  return {
    calls: n(bucket?.calls),
    promptTokens: n(bucket?.promptTokens),
    completionTokens: n(bucket?.completionTokens),
    totalTokens: n(bucket?.totalTokens),
  };
}

function normalizeUsageDay(raw) {
  const day = emptyUsageDay(typeof raw?.date === 'string' ? raw.date : utcDayString());
  Object.assign(day, normalizeUsageBucket(raw));
  for (const [key, value] of Object.entries(raw?.byProvider ?? {})) {
    if (typeof key === 'string') day.byProvider[key] = normalizeUsageBucket(value);
  }
  for (const [key, value] of Object.entries(raw?.byAgent ?? {})) {
    if (typeof key === 'string') day.byAgent[key] = normalizeUsageBucket(value);
  }
  return day;
}

/**
 * Load today's aggregate from disk. A missing, corrupt, or
 * yesterday-dated file starts a fresh day — the previous day's totals
 * are simply not carried over (each day stands on its own).
 */
export function getUsageDay() {
  const today = utcDayString();
  try {
    if (existsSync(USAGE_FILE_PATH)) {
      const raw = JSON.parse(readFileSync(USAGE_FILE_PATH, 'utf-8'));
      if (raw && raw.date === today) return normalizeUsageDay(raw);
    }
  } catch {
    // Corrupt file: start fresh below; the next save overwrites it.
  }
  return emptyUsageDay(today);
}

function saveUsageDay(day) {
  writeFileDurableSync(USAGE_FILE_PATH, JSON.stringify(day, null, 2) + '\n');
}

/**
 * Add one upstream call's usage to today's aggregate (overall, by
 * provider, by agent) and persist it atomically. Best-effort: returns
 * the updated day aggregate, or null when anything fails — never
 * throws, so a usage write can never break or delay a dispatch.
 */
export function recordUsage({ provider, agentId, usage }) {
  try {
    const day = getUsageDay();
    const u = {
      prompt: Number.isFinite(usage?.prompt) && usage.prompt > 0 ? Math.floor(usage.prompt) : 0,
      completion: Number.isFinite(usage?.completion) && usage.completion > 0 ? Math.floor(usage.completion) : 0,
      total: Number.isFinite(usage?.total) && usage.total > 0 ? Math.floor(usage.total) : 0,
    };
    const add = (bucket) => {
      bucket.calls += 1;
      bucket.promptTokens += u.prompt;
      bucket.completionTokens += u.completion;
      bucket.totalTokens += u.total;
    };
    add(day);
    if (typeof provider === 'string' && provider) {
      day.byProvider[provider] ??= emptyUsageBucket();
      add(day.byProvider[provider]);
    }
    if (typeof agentId === 'string' && agentId) {
      day.byAgent[agentId] ??= emptyUsageBucket();
      add(day.byAgent[agentId]);
    }
    saveUsageDay(day);
    return day;
  } catch {
    return null;
  }
}

/**
 * The same three tools as OpenAI function definitions, sent with every
 * chat-completions request. GPT-OSS uses native tool_calls whenever it
 * feels like it (it did so on the very first live test, with no `tools`
 * array sent at all) — and with no definitions to constrain it, it
 * invents names ("wiki"). Sending the definitions pins native calls to
 * the exact names, and the arguments arrive under the parameter names
 * below, which extractToolArgs already reads. The strict-JSON text
 * contract stays as the fallback: the model sometimes answers in prose
 * with a JSON blob instead, and the loop parses that the same way.
 */
export const OPENAI_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'wikipedia',
      description: 'Look up a topic on Wikipedia and return a short summary.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'The topic to look up, e.g. "Ada Lovelace"' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'weather',
      description: 'Current weather and a 3-day outlook for any place on Earth.',
      parameters: {
        type: 'object',
        properties: {
          place: { type: 'string', description: 'A place name, e.g. "Denver"' },
        },
        required: ['place'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'calculator',
      description: 'Evaluate a math expression (no network, runs locally).',
      parameters: {
        type: 'object',
        properties: {
          expression: { type: 'string', description: 'A math expression, e.g. "2 + 3 * 4"' },
        },
        required: ['expression'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'web_search',
      description: 'Search the web (Linkup first, Bing/DuckDuckGo fallback) and return real result titles and links.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'A search query, e.g. "keyless free LLM API no api key"' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_automation',
      description:
        'Create a new scheduled prompt automation in the runner. Args is a JSON object with name, schedule (cron), agentId, channelId "conv-build-room", target (the prompt). Refused when it would spend, publish, release, or delete.',
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: 'The JSON object for the automation' },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'add_provider',
      description:
        'Add a new LLM provider to the registry (validated with a live test call first; keyless providers pass keyless true, keyed providers pass keyEnv naming the env var holding the key). Args is a JSON object with id, name, baseUrl, model, and keyless true or keyEnv.',
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: 'The JSON object for the provider' },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'reassign_agent',
      description:
        'Change one agent\'s LLM assignment (provider + model) in the runner state, LLM fields only, to a validated provider (keyless, or keyed with its key configured). Args is a JSON object with agentId, provider, reason.',
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: 'The JSON object for the reassignment' },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'repo_read',
      description:
        'Read a file in the mem20 repo (/opt/mem20) — or the excerpt around a search string in it. Returns at most ~1000 chars. Never reads secrets or git internals. Args is a JSON object with file (repo-relative path) and optional find (sentence to centre the excerpt on). On an implement job, reads are scoped to the subsystems the job design names — a read outside that scope is refused.',
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: 'The JSON object for the read' },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'stage_patch',
      description:
        'Stage ONE small patch for your job\'s implement stage: the smallest verified correction to one repo file. Args is a JSON object with jobId (from the runner context in your prompt), file (repo-relative path), oldText (exact text, must occur exactly once), newText, message (one-line commit message). Stages the patch for the governed push — it does NOT edit the repo. Refused for workflow files, requirements.txt, and secrets, and unless your job is on its implement stage.',
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: 'The JSON object for the patch' },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'fetch_url',
      description:
        'Fetch a public URL and return its text (HTML stripped to text, ~8000 chars). Use it to read the LIVE site — e.g. mem20.com — instead of guessing from the repo copy. Public http(s) only. Args is a JSON object with url.',
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: 'The JSON object for the fetch' },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'room_read',
      description:
        'Read the Build Room (conv-build-room) from the runner state: the work that needs assigning and the agents available. The Orchestrator\'s triage tool — call it first on every triage run. Args is a JSON object (all optional) with what ("unassigned" by default: triage + gate items and recent messages; "room": recent messages; "agents": agents matching "role") and, for "agents", role (a keyword, e.g. "backend").',
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: 'The JSON object for the room read' },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'room_write',
      description:
        'Post a message to the Build Room (conv-build-room) — the write half of room_read. Assign work by @mentioning an agent by name or @agent-id with a clear brief, or report a delivery. The message lands in the room record room_read reads. Args is a JSON object with text (the message, may @mention an agent) and optional kind (one of cron, orchestrator, supervisor, mention, researcher, resend, gate, triage — defaults to "mention" when the text @mentions an agent, else your role kind). Text is capped at 4000 chars.',
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: 'The JSON object for the room write' },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'toolchest_search',
      description:
        'Search the mem20 tool catalog (527 tools) by keyword and/or domain. Returns up to 10 matching tools with name, domain, description, and argument names. Args is a JSON object with query (keyword) and optional domain.',
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: 'The JSON object for the search' },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'toolchest_call',
      description:
        'Invoke one mem20 tool by name with JSON arguments, through the toolchest bridge. Returns the real result. Destructive actions (delete, remove, destroy, spend, publish, release, sell, charge, refund) and anything that publishes outside mem20 are refused. Args is a JSON object with tool (name) and arguments (object).',
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: 'The JSON object for the call' },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'shell',
      description:
        'Run a shell command as the teamz user (gh, file reads/writes, git, tests). 30s timeout and ~4000 chars of output. A non-zero exit comes back with its exit code and stderr so you can fix the command and retry. Args is a JSON object with command (the shell command) and optional cwd. On an implement job, a command that reads a repo file outside the subsystems the job design names is refused.',
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: 'The JSON object for the command' },
        },
        required: ['args'],
      },
    },
  },
  // --- 99 tools ported from src/lib/tools.ts (Dec 1, 2026) ---
  // One `args` string each: extractToolArgs pulls the single string
  // out of the model's arguments JSON (known key first, else first
  // string value), exactly like wikipedia/weather/calculator.
  {
    type: 'function',
    function: {
      name: "dictionary",
      description: "Look up definitions for an English word.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a word, e.g. \"serendipity\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "word_related",
      description: "Find synonyms and related words for a word.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a word, e.g. \"happy\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "countries",
      description: "Capital, region, income level and population for a country.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a country name, e.g. \"France\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "exchange_rates",
      description: "Current exchange rates for a currency against major currencies.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a currency code, e.g. \"USD\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "currency_convert",
      description: "Convert an amount from one currency to another.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "an amount and two codes, e.g. \"100 USD to EUR\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "holidays",
      description: "List a country's public holidays for a year.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a year and a country code, e.g. \"2026 US\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "world_time",
      description: "Current local time, UTC offset and day of year for a timezone.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a timezone, e.g. \"America/Denver\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "sunrise_sunset",
      description: "Sunrise, sunset, solar noon and day length for coordinates.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "latitude and longitude, e.g. \"39.74,-104.99\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "iss_location",
      description: "Where the International Space Station is right now.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "no arguments needed" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "hacker_news",
      description: "Search Hacker News stories by keyword.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a search query, e.g. \"rust\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "github_repo",
      description: "Search GitHub repositories by keyword, most starred first.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a search query, e.g. \"machine learning\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "github_user",
      description: "Look up a GitHub user profile.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a GitHub username, e.g. \"torvalds\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "crossref",
      description: "Search scholarly works by keyword.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a search query, e.g. \"memory consolidation\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "open_library",
      description: "Search books by title, author or keyword.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a search query, e.g. \"Dune\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "quotes",
      description: "Get a random inspirational quote.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "no arguments needed" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "trivia",
      description: "Get a random multiple-choice trivia question with its answer.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "no arguments needed" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "chuck_norris_joke",
      description: "Get a random Chuck Norris joke.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "no arguments needed" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "advice",
      description: "Get a random piece of life advice.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "no arguments needed" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "cat_fact",
      description: "Get a random fact about cats.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "no arguments needed" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "bored",
      description: "Get a random activity idea for when you are bored.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "no arguments needed" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "age_predict",
      description: "Predict an age from a first name.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a first name, e.g. \"Michael\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "gender_predict",
      description: "Predict a gender from a first name.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a first name, e.g. \"Michael\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "nationality_predict",
      description: "Predict likely nationalities from a first name.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a first name, e.g. \"Michael\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "random_user",
      description: "Get a random person with name, email, country and age.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "no arguments needed" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "crypto_price",
      description: "Current USD price for a cryptocurrency.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a CoinGecko coin id, e.g. \"bitcoin\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "earthquakes",
      description: "The most recent earthquakes worldwide.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "no arguments needed" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "air_quality",
      description: "Current PM2.5, PM10 and US AQI for coordinates.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "latitude and longitude, e.g. \"39.74,-104.99\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "geocode",
      description: "Find the coordinates of a place name.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a place name, e.g. \"Denver\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "reverse_geocode",
      description: "Find the address for a pair of coordinates.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "latitude and longitude, e.g. \"39.74,-104.99\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "elevation",
      description: "Ground elevation in metres for coordinates.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "latitude and longitude, e.g. \"39.74,-104.99\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "dog_fact",
      description: "Get a random fact about dogs.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "no arguments needed" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "poetry",
      description: "Get a random poem with its title and author.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "no arguments needed" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "useless_fact",
      description: "Get a random useless fact.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "no arguments needed" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "word_count",
      description: "Count the words, characters, and lines in a piece of text.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "text, e.g. \"The quick brown fox\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "char_count",
      description: "Count characters with and without spaces.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "text, e.g. \"hello world\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "case_convert",
      description: "Convert text to upper, lower, title, or sentence case.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a mode and text, e.g. \"upper: hello world\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "slugify",
      description: "Turn text into a URL-friendly slug (lowercase, hyphens).",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "text, e.g. \"Hello, World! How are you?\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "reverse_text",
      description: "Reverse a piece of text character by character.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "text, e.g. \"hello\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "base64_encode",
      description: "Encode text as base64.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "text, e.g. \"hello world\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "base64_decode",
      description: "Decode base64 text back to plain text.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "base64 text, e.g. \"aGVsbG8gd29ybGQ=\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "url_encode",
      description: "Percent-encode text for use in a URL.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "text, e.g. \"hello world & friends\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "url_decode",
      description: "Decode percent-encoded URL text back to plain text.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "encoded text, e.g. \"hello%20world%20%26%20friends\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "rot13",
      description: "Apply the ROT13 letter rotation to text.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "text, e.g. \"hello world\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "sort_lines",
      description: "Sort the lines of a multi-line text alphabetically.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "multi-line text, e.g. \"banana\\napple\\ncherry\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "dedupe_lines",
      description: "Remove duplicate lines, keeping the first occurrence and order.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "multi-line text, e.g. \"apple\\nbanana\\napple\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "reading_time",
      description: "Estimate how long a text takes to read at 200 words per minute.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "text, e.g. \"The quick brown fox jumps over the lazy dog.\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "lorem_ipsum",
      description: "Generate paragraphs of classic lorem ipsum text.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a paragraph count, e.g. \"2\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "random_password",
      description: "Generate a random password from letters, digits, and symbols.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a length from 4 to 128, e.g. \"16\" (defaults to 16)" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "uuid_generate",
      description: "Generate a random version 4 UUID.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "no arguments needed" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "random_choice",
      description: "Pick one option at random from a comma-separated list.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "comma-separated options, e.g. \"pizza, tacos, sushi\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "shuffle_list",
      description: "Shuffle a comma-separated list into a random order.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "comma-separated items, e.g. \"red, green, blue\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "percentage",
      description: "Work out a percentage of a number, or a number as a percentage of another.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "\"20% of 150\" or \"30 of 200 as percent\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "tip_calculator",
      description: "Work out the tip and total for a bill, optionally split between people.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "\"60 20\" (bill + tip percent) or \"60 20 3\" (bill + percent + people)" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "loan_payment",
      description: "Monthly payment for a loan from principal, annual rate, and term in years.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "\"200000 6.5 30\" (principal, annual rate %, years)" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "compound_interest",
      description: "Final amount and interest earned with annual compounding.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "\"1000 5 10\" (principal, annual rate %, years)" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "bmi",
      description: "Body mass index and category from weight in kg and height in metres.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "\"70 1.75\" (kg, metres)" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "unit_length",
      description: "Convert a length between mm, cm, m, km, in, ft, yd, and mi.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "\"10 km to mi\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "unit_weight",
      description: "Convert a weight between mg, g, kg, oz, lb, and t.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "\"5 kg to lb\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "unit_temperature",
      description: "Convert a temperature between Celsius, Fahrenheit, and Kelvin.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "\"100 C to F\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "unit_volume",
      description: "Convert a volume between ml, l, gal, qt, pt, cup, and floz.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "\"2 l to ml\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "unit_speed",
      description: "Convert a speed between mph, kmh, m/s, and knots.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "\"60 mph to kmh\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "unit_data",
      description: "Convert a data size between B, KB, MB, GB, and TB (base 1024).",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "\"2048 MB to GB\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "unit_area",
      description: "Convert an area between m2, ft2, km2, mi2, acre, and ha.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "\"100 m2 to ft2\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "prime_check",
      description: "Check whether a whole number is prime (up to 1 trillion).",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a whole number, e.g. \"97\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "gcd_lcm",
      description: "Greatest common divisor and least common multiple of two whole numbers.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "\"12 18\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "statistics",
      description: "Count, mean, median, mode, min, and max of a list of numbers.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "comma-separated numbers, e.g. \"1, 2, 2, 3, 4\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "roman_numerals",
      description: "Convert between decimal numbers (1-3999) and Roman numerals.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "\"42\" (to Roman) or \"XLII\" (to decimal)" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "current_time",
      description: "Current time in UTC and local time as ISO strings.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "no arguments needed" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "unix_timestamp",
      description: "Current unix timestamp, or the timestamp for an ISO date.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "empty for now, or an ISO date, e.g. \"2026-01-01T00:00:00Z\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "date_convert",
      description: "Convert between a unix timestamp (seconds) and an ISO date.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a unix timestamp or an ISO date, e.g. \"1767225600\" or \"2026-01-01T00:00:00Z\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "date_diff",
      description: "Days, hours and minutes between two dates.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "two dates joined by \"to\", e.g. \"2026-01-01 to 2026-12-01\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "date_add",
      description: "Add days, weeks, months or years to a date.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a date plus an amount, e.g. \"2026-01-01 + 30 days\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "day_of_week",
      description: "The weekday name for a date.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a date, e.g. \"2026-01-01\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "age_calculator",
      description: "Age in years and days lived from a birthdate.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a birthdate, e.g. \"1990-06-15\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "countdown",
      description: "Days, hours and minutes until a future date.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a future date, e.g. \"2027-01-01\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "week_number",
      description: "ISO week number and year for a date (today if empty).",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a date, e.g. \"2026-01-01\", or empty for today" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "business_days",
      description: "Count of Monday-to-Friday days between two dates.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "two dates joined by \"to\", e.g. \"2026-01-01 to 2026-01-31\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "moon_phase",
      description: "Moon phase name and illumination for a date (today if empty).",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a date, e.g. \"2026-01-01\", or empty for today" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "timezone_convert",
      description: "Convert a datetime from one time zone to another.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a datetime, a source zone, \"to\", and a target zone, e.g. \"2026-01-01T12:00:00 America/Denver to UTC\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "sha256",
      description: "Hash text with SHA-256 and return the hex digest.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "text to hash, e.g. \"hello\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "sha512",
      description: "Hash text with SHA-512 and return the hex digest.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "text to hash, e.g. \"hello\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "sha1",
      description: "Hash text with SHA-1 and return the hex digest.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "text to hash, e.g. \"hello\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "hex_encode",
      description: "Encode text as hexadecimal.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "text to encode, e.g. \"hello\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "hex_decode",
      description: "Decode a hex string back to text.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a hex string, e.g. \"68656c6c6f\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "json_pretty",
      description: "Pretty-print JSON with 2-space indentation.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "JSON text, e.g. '{\"a\":1}'" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "json_validate",
      description: "Check whether text is valid JSON.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "JSON text, e.g. '{\"a\":1}'" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "json_minify",
      description: "Minify JSON by removing extra whitespace.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "JSON text, e.g. '{\"a\": 1}'" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "html_escape",
      description: "Escape HTML special characters (& < > \" ').",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "text to escape, e.g. \"<b>hi</b>\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "html_unescape",
      description: "Unescape HTML entities back to plain text.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "escaped text, e.g. \"&lt;b&gt;hi&lt;/b&gt;\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "color_convert",
      description: "Convert a color between hex and rgb.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a hex color like \"#ff5733\" or an rgb color like \"rgb(255, 87, 51)\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "color_contrast",
      description: "WCAG contrast ratio between two hex colors, with the AA verdict.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "two hex colors, e.g. \"#000000 #ffffff\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "csv_to_json",
      description: "Convert CSV text (first row headers) to a JSON array of objects.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "CSV text, e.g. \"name,age\\nAda,36\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "dice_roll",
      description: "Roll dice in NdM form and return each roll plus the total.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "dice in NdM form, e.g. \"2d6\" or \"1d20\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "coin_flip",
      description: "Flip a coin and return heads or tails.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "no arguments needed" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "random_number",
      description: "Return a random integer in a min-max range, inclusive.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a min-max range, e.g. \"1-100\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "random_color",
      description: "Return a random color as a hex code with its RGB values.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "no arguments needed" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "random_date",
      description: "Return a random date within a date range.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a date range, e.g. \"2026-01-01 to 2026-12-31\"" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "random_word",
      description: "Return a random common English word.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "no arguments needed" },
        },
        required: ['args'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: "random_hex",
      description: "Return random bytes as a hex string.",
      parameters: {
        type: 'object',
        properties: {
          args: { type: 'string', description: "a byte count, e.g. 8 (default 8)" },
        },
        required: ['args'],
      },
    },
  },
];

/**
 * The function-calling declarations the model actually receives for one
 * dispatch (Dec 1, 2026 — the 100-tool build): only the tools that agent
 * is allowed to call. The full OPENAI_TOOLS registry is 114 declarations
 * (~31k chars) — sending all of them on every call would blow the 14k
 * free-API prompt cap before a single message is counted, and would tell
 * the model about tools it is not allowed to use. Absent or empty
 * permissions mean unrestricted (direct /chat callers, pre-permission
 * behavior). Mirrors inventoryText's filtering for the prompt text.
 */
export function openaiToolsFor(permissions) {
  if (!Array.isArray(permissions) || permissions.length === 0) return OPENAI_TOOLS;
  const allowed = new Set(permissions);
  return OPENAI_TOOLS.filter((t) => allowed.has(t.function.name));
}

// Free Pollinations Classic API prompt cap (Jesse, Nov 28, 2026, raised
// Nov 29, 2026): the free tier rejects prompts over 16,000 characters
// (messages + tools) with a 413, and a 413 kills the whole dispatch —
// which the runner then retries, burning a full set of calls for
// nothing. That is a large part of why the fleet has been burning calls
// for two days. Enforce a 14,000-character cap (Jesse Nov 29: "we
// actually have 16k for the prompt limit, i said 10k to keep it loose,
// so go ahead and raise the limit to 14000") so a long room_read dump
// can never 413. The system prompt and the most recent message are
// always kept; older middle messages are dropped (oldest first) and
// any single over-long message is truncated in place with a marker.
const FREE_PROMPT_CHAR_LIMIT = 14_000;
export { FREE_PROMPT_CHAR_LIMIT };

/**
 * Context accounting (teamz #30, Nov 29, 2026 — "the context
 * problem"): the sizes, in characters, of what one dispatch actually
 * sends — the composed system prompt, the team-memory block inside
 * it, the user prompt, and the tool schemas. Logged per dispatch and
 * stored in the usage fact, so a drop in tokens per dispatch is
 * measurable instead of asserted. The system prompt dominates: the
 * Orchestrator's runs ~11.7k chars, and the tool schemas add ~6.1k
 * on top of that — which is why the room-context block (runner side,
 * ~1k chars once) pays for itself against a single room_read turn
 * that would re-send the whole transcript.
 */
export function dispatchContextSizes({ systemPrompt = '', memoryText = '', prompt = '', toolsChars = 0 } = {}) {
  const system = String(systemPrompt ?? '').length;
  const memory = String(memoryText ?? '').length;
  const promptChars = String(prompt ?? '').length;
  const tools = Number(toolsChars) || 0;
  return { system, memory, prompt: promptChars, tools, total: system + promptChars + tools };
}

export function truncateForFreeTier(messages, tools = OPENAI_TOOLS) {
  const toolsChars = JSON.stringify(tools).length;
  const budget = FREE_PROMPT_CHAR_LIMIT - toolsChars;
  // Measure the prompt the way the API and the tests do: the JSON of the
  // whole messages array (brackets + commas included). Summing the
  // individual message JSONs undercounts by (n - 1) commas + 2 brackets,
  // which is how a fitted prompt once came out 4 chars over the cap.
  const sizeOf = (arr) => JSON.stringify(arr).length;
  const before = sizeOf(messages) + toolsChars;
  if (before <= FREE_PROMPT_CHAR_LIMIT) return messages;
  const kept = messages.map((m) => ({ ...m }));
  // A single message whose content alone busts the budget gets cut down.
  for (const m of kept) {
    if (typeof m.content === 'string' && JSON.stringify(m).length > budget) {
      m.content = m.content.slice(0, Math.max(0, budget - 200)) + '\n…[truncated to fit the free-API 14k prompt cap]';
    }
  }
  // Drop the oldest middle messages (system first + last message stay)
  // until the whole prompt fits.
  let out = kept;
  while (out.length > 2 && sizeOf(out) > budget) {
    out = [out[0], ...out.slice(2)];
  }
  // If system + last alone still bust it, cut the last message's content.
  let size = sizeOf(out);
  if (size > budget && out.length > 1 && typeof out[out.length - 1].content === 'string') {
    const last = out[out.length - 1];
    last.content = last.content.slice(0, Math.max(0, last.content.length - (size - budget) - 200)) + '\n…[truncated to fit the free-API 14k prompt cap]';
    size = sizeOf(out);
  }
  log(`free-API prompt cap: ${before} chars over the 14k limit — truncated to ${size + toolsChars} chars (system prompt + latest kept)`);
  return out;
}

/**
 * One chat-completions call. `deadline` is the absolute timestamp the
 * reply must be ready by; retries only happen when the wait still fits
 * inside it, and the per-call timeout is the time left to it (capped at
 * UPSTREAM_TIMEOUT_MS). Throws on failure — the loop decides what that
 * means (first turn: real failure; later: observation + fallback).
 */
async function callPollinations(openAiMessages, deadline, tools = OPENAI_TOOLS) {
  // Enforce the free-API prompt cap before any attempt: a 413 wastes the
  // whole dispatch and the runner retries it, burning calls for nothing.
  openAiMessages = truncateForFreeTier(openAiMessages, tools);
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining < 2000) throw new Error('no time left in dispatch budget');
    const timeoutMs = Math.min(UPSTREAM_TIMEOUT_MS, remaining);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers = { 'Content-Type': 'application/json' };
      if (KEYED) headers.Authorization = `Bearer ${POLLINATIONS_API_KEY}`;
      // The anonymous tier counts EVERY request against its per-IP
      // window, retries included. Move the spacing marker to each
      // attempt, not just the first: the next propose call must wait
      // 50s from the last actual request, or it eats a 402. (The
      // weather test proved this: a retry at the end of call 1 left
      // call 2 only ~11s after the last request, and it 402'd.)
      upstreamStarts.set('pollinations', Date.now());
      const res = await fetch(POLLINATIONS_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: MODEL, messages: openAiMessages, tools, stream: false }),
        signal: controller.signal,
      });
      const text = await res.text();
      if (res.ok) {
        let payload;
        try {
          payload = JSON.parse(text);
        } catch {
          throw new Error('Pollinations returned non-JSON on success');
        }
        const reply = extractReplyText(payload);
        if (reply && isUpstreamErrorReply(reply)) {
          // 200 with the credit refusal as content: throw it as the
          // 402 it is (see isUpstreamErrorReply). Thrown via lastError
          // so the catch below re-throws it immediately, without a
          // pointless retry against an exhausted account.
          lastError = new Error(`Pollinations 402: ${reply.slice(0, 240)}`);
          log(`pollinations attempt ${attempt} failed: ${lastError.message}`);
          throw lastError;
        }
        if (reply) {
          return {
            text: reply,
            usage: extractUsage(payload),
            toolCalls: extractNativeToolCalls(payload),
            content: typeof payload.choices[0].message.content === 'string' ? payload.choices[0].message.content : '',
          };
        }
        throw new Error('Pollinations returned an empty reply');
      }
      lastError = new Error(`Pollinations ${res.status}: ${text.slice(0, 240)}`);
      log(`pollinations attempt ${attempt} failed: ${lastError.message}`);
      if ((res.status === 402 || res.status === 429) && attempt < 3) {
        const waitMs = Math.min(parseRetryAfterSeconds(res, text) * 1000, 25_000);
        if (Date.now() + waitMs < deadline - 2000) {
          log(`rate-limited, retrying in ${Math.ceil(waitMs / 1000)}s`);
          await sleep(waitMs);
          continue;
        }
        log('rate-limited and not enough budget left to retry');
      }
      throw lastError;
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new Error('Pollinations did not respond in the time left');
      }
      if (err === lastError) throw err;
      lastError = err instanceof Error ? err : new Error(String(err));
      // Network error: one quick retry if budget allows. startedAt is
      // reconstructed from the deadline (deadline = startedAt + budget).
      const elapsed = Date.now() - (deadline - DISPATCH_DEADLINE_MS);
      if (attempt < 3 && elapsed < DISPATCH_DEADLINE_MS - 15_000) {
        log(`network error, retrying: ${lastError.message}`);
        await sleep(2000);
        continue;
      }
      throw lastError;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError ?? new Error('Pollinations request failed');
}

/**
 * One chat-completions call to a non-Pollinations provider from the
 * registry (OpenAI-compatible). Same shape as callPollinations minus the
 * Pollinations-specific retry logic: a 402/429 throws with the status in
 * the message so the /chat handler records a rate-limit event honestly
 * instead of inventing a reply. A keyed provider (keyEnv set) sends its
 * key as a Bearer token, read from the named env var at call time — the
 * key is never logged. A keyed provider whose env var is unset throws
 * naming the provider and the missing env var.
 */
async function callGenericProvider(provider, openAiMessages, deadline, tools = OPENAI_TOOLS) {
  const remaining = deadline - Date.now();
  if (remaining < 2000) throw new Error('no time left in dispatch budget');
  const headers = { 'Content-Type': 'application/json' };
  if (provider.keyEnv) {
    const key = (process.env[provider.keyEnv] ?? '').trim();
    if (!key) throw new Error(`provider "${provider.id}" needs API key in env var "${provider.keyEnv}" — not set`);
    headers.Authorization = `Bearer ${key}`;
  }
  // 429 retry (DeepInfra Nov 30, 2026; NVIDIA Dec 17, 2026): a 429 is
  // transient — DeepInfra "Model busy", NVIDIA NIM ~6 req/min for the
  // whole Teamz key (measured Dec 17: 429 on the 7th hunt-sized call
  // even at a 10s gap) — but the first 429 kills the whole dispatch
  // under kill-on-limit, and the Pollinations fallback behind NVIDIA
  // has no balance (402), so failing over instantly is failing, period.
  // Retry the primary with backoff (15s/30s/60s; Retry-After honoured
  // up to 60s) while the dispatch deadline has room. The wait happens
  // inside the per-provider serial queue, so it also paces every other
  // agent behind this call instead of letting them 429 in turn.
  const maxAttempts = provider.id === 'nvidia' ? 4 : provider.id === 'deepinfra' ? 3 : 1;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const attemptRemaining = deadline - Date.now();
    if (attemptRemaining < 2000) throw new Error('no time left in dispatch budget');
    const timeoutMs = Math.min(UPSTREAM_TIMEOUT_MS, attemptRemaining);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      upstreamStarts.set(provider.id, Date.now());
      const res = await fetch(provider.baseUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: provider.model, messages: openAiMessages, tools, stream: false }),
        signal: controller.signal,
      });
      const text = await res.text();
      if (res.ok) {
        let payload;
        try {
          payload = JSON.parse(text);
        } catch {
          throw new Error(`${provider.id} returned non-JSON on success`);
        }
        const reply = extractReplyText(payload);
        if (reply && isUpstreamErrorReply(reply)) {
          // Same 200-with-error-content refusal as Pollinations: throw
          // it as a 402 so the /chat handler records a rate-limit event
          // instead of handing the error text back as an answer.
          throw new Error(`${provider.id} 402: ${reply.slice(0, 240)}`);
        }
        if (reply) {
          return {
            text: reply,
            usage: extractUsage(payload),
            toolCalls: extractNativeToolCalls(payload),
            content: typeof payload.choices[0].message.content === 'string' ? payload.choices[0].message.content : '',
          };
        }
        throw new Error(`${provider.id} returned an empty reply`);
      }
      if ((res.status === 429 || res.status >= 500) && attempt < maxAttempts) {
        const header = Number(res.headers.get('retry-after'));
        const waitMs =
          Number.isFinite(header) && header > 0
            ? Math.min(header * 1000, 60_000)
            : [15_000, 30_000, 60_000][attempt - 1] ?? 60_000;
        if (Date.now() + waitMs + 10_000 < deadline) {
          log(
            `${provider.id} ${res.status}, retrying (attempt ${attempt + 1}/${maxAttempts}) in ${Math.ceil(waitMs / 1000)}s`,
          );
          await sleep(waitMs);
          continue;
        }
        log(`${provider.id} ${res.status} and not enough dispatch budget left to retry`);
      }
      // Include the URL in the error: a 404 here usually means the registry's
      // baseUrl is wrong (DeepInfra was registered as the API root
      // https://api.deepinfra.com/v1 instead of .../v1/chat/completions,
      // Nov 28, 2026 — every agent 404'd and the failure looked transient
      // because direct tests used the right URL). Naming the URL makes that
      // visible immediately instead of looking like a provider outage.
      throw new Error(`${provider.id} ${res.status} at ${provider.baseUrl}: ${text.slice(0, 240)}`);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw new Error(`${provider.id} did not respond in the time left`);
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(`${provider.id} did not respond in the time left`);
}

/**
 * Route one upstream call by the agent's assigned provider (from the
 * registry; 'pollinations' when unassigned). Pollinations keeps its own
 * client above; every other provider goes through the generic
 * OpenAI-compatible client. Per-provider spacing is enforced by
 * callWithSpacing, so one provider's limit never throttles another.
 * Returns { text, usage, toolCalls, content } — the reply text, the
 * call's token counts (zeros when the provider omits usage), the
 * model's native tool calls when it made any (teamz #23), and the
 * message's raw content string.
 */
// Pollinations fallback circuit breaker (Dec 17, 2026): the keyed
// Pollinations account has no balance — every fallback attempt 402s
// ("needs about $0.0159 available") and, under kill-on-limit, that 402
// replaces the real primary error and kills the dispatch. Once a
// balance 402 is seen, skip the fallback for 6h and surface the
// PRIMARY error honestly; a top-up (Jesse's call, spending gate) is
// picked up after the window or on restart. Never silent, never faked.
let pollinationsBalanceBlockedUntil = 0;
export function isPollinationsBalanceError(message) {
  return /pollinations 402/i.test(String(message ?? '')) &&
    /balance|top up|credits/i.test(String(message ?? ''));
}
export function pollinationsFallbackBlocked(now = Date.now()) {
  return now < pollinationsBalanceBlockedUntil;
}

async function callUpstream(providerId, openAiMessages, deadline, tools = OPENAI_TOOLS) {
  const registry = loadRegistry();
  const provider = registry.providers.find((p) => p.id === providerId) ??
    registry.providers.find((p) => p.id === 'pollinations');
  if (!provider) throw new Error(`no provider available (asked for "${providerId}")`);
  if (provider.id === 'pollinations') {
    return callWithSpacing('pollinations', () => callPollinations(openAiMessages, deadline, tools));
  }
  try {
    return await callWithSpacing(provider.id, () =>
      callGenericProvider(provider, openAiMessages, deadline, tools),
    );
  } catch (err) {
    // Jesse Dec 17 00:01: Pollinations fallback for BOTH Teamz (behind
    // NVIDIA) and fleetz (behind DeepInfra). The primary error is
    // logged verbatim — the first version of this failover logged
    // `undefined` and hid every NVIDIA 429 behind a Pollinations 402.
    const primaryMessage = err instanceof Error ? err.message : String(err);
    if (pollinationsFallbackBlocked()) {
      log(
        `upstream ${provider.id} failed: ${primaryMessage} — Pollinations fallback skipped (balance circuit breaker open)`,
      );
      throw err;
    }
    log(`upstream ${provider.id} failed: ${primaryMessage} — failing over to Pollinations`);
    try {
      return await callWithSpacing('pollinations', () =>
        callPollinations(openAiMessages, deadline, tools),
      );
    } catch (fallbackErr) {
      const fallbackMessage =
        fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
      if (isPollinationsBalanceError(fallbackMessage)) {
        pollinationsBalanceBlockedUntil = Date.now() + 6 * 60 * 60 * 1000;
        log(
          'pollinations fallback 402 balance — circuit breaker open for 6h; primary errors surface directly',
        );
        throw new Error(
          `${primaryMessage} (Pollinations fallback unavailable: 402 balance)`,
        );
      }
      throw new Error(
        `${primaryMessage} (Pollinations fallback also failed: ${fallbackMessage})`,
      );
    }
  }
}

function toOpenAiMessages(agent, messages) {
  const system =
    agent?.systemPrompt?.trim() ||
    `You are ${agent?.name ?? 'Atlas'}, a helpful AI agent.`;
  const out = [{ role: 'system', content: system }];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (typeof m?.content !== 'string' || !m.content.trim()) continue;
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const content =
      m.authorName && role === 'user' ? `[${m.authorName}]: ${m.content}` : m.content;
    out.push({ role, content });
  }
  return out;
}

/**
 * Read-only summary of the headless runner's state.
 *
 * The runner keeps its jobs in /var/lib/teamz-runner/state.json; the
 * Teamz UI's in-tab runner cannot see them, so /runner-state exposes
 * the jobs (and only the jobs) to the UI. Curated, never invented:
 * every field below comes straight from state.json. No writes.
 */
function readRunnerState() {
  const raw = readFileSync(RUNNER_STATE_PATH, 'utf-8');
  const state = JSON.parse(raw);
  const pickJob = (j) => ({
    id: j?.id ?? '',
    name: j?.name ?? '',
    description: j?.description ?? '',
    schedule: j?.schedule ?? { kind: 'manual' },
    enabled: j?.enabled === true,
    status: j?.status ?? '',
    currentStageIndex: Number.isFinite(j?.currentStageIndex) ? j.currentStageIndex : 0,
    stages: Array.isArray(j?.stages)
      ? j.stages.map((s) => ({
          stage: s?.stage ?? '',
          agentId: s?.agentId ?? '',
          humanInput: s?.humanInput === true,
        }))
      : [],
    runs: Array.isArray(j?.runs)
      ? j.runs.slice(-10).map((r) => ({
          id: r?.id ?? '',
          stage: r?.stage ?? '',
          status: r?.status ?? '',
          startedAt: r?.startedAt ?? null,
          output: typeof r?.output === 'string' ? r.output.slice(0, 500) : '',
        }))
      : [],
    lastRunAt: j?.lastRunAt ?? null,
    workdir: j?.workdir ?? '',
    channelId: j?.channelId ?? '',
  });
  return {
    jobs: Array.isArray(state?.jobs) ? state.jobs.map(pickJob) : [],
    triggers: Array.isArray(state?.triggers) ? state.triggers : [],
    cronJobs: Array.isArray(state?.cronJobs) ? state.cronJobs : [],
    approvals: Array.isArray(state?.approvals) ? state.approvals : [],
    agents: Array.isArray(state?.agents)
      ? state.agents.map((a) => ({
          id: a?.id ?? '',
          name: a?.name ?? '',
          model: a?.model ?? '',
          provider: a?.provider ?? 'pollinations',
          endpointUrl: a?.endpointUrl ?? '',
        }))
      : [],
    channelMessages: Array.isArray(state?.channelMessages)
      ? state.channelMessages.slice(-20).map((m) => ({
          id: m?.id ?? '',
          channelId: m?.channelId ?? '',
          agentId: m?.agentId ?? '',
          agentName: m?.agentName ?? '',
          kind: m?.kind ?? '',
          text: typeof m?.text === 'string' ? m.text.slice(0, 2000) : '',
          ts: m?.ts ?? null,
        }))
      : [],
    rateLimitRescues: Array.isArray(state?.rateLimitRescues) ? state.rateLimitRescues.slice(-20) : [],
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => {
      chunks.push(c);
      if (Buffer.concat(chunks).length > 1_000_000) {
        reject(new Error('request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

/* --- POST /automations: the Orchestrator's governed job-creation path.
 * Localhost-only (the runner and the agent tools on this host). Validates
 * the proposal the same way runner-lib's validateAutomationProposal does
 * — same rules, kept in sync — then appends the cron job to state.json
 * with an atomic write. Refusals return 403 with the reason; carve-outs
 * (spend / publish / release / delete) are refused, never auto-approved,
 * and the response says to route them to the Reviewer. ----------------------- */

const AUTOMATION_CARVE_OUT =
  /\b(spend|spending|pay|payment|purchase|buy|charge|publish|public|release|deploy|delete|destroy|remove|wipe|drop)\b/i;

function isValidCronField(field, lo, hi) {
  if (typeof field !== 'string' || !field.trim()) return false;
  for (const token of field.split(',')) {
    const t = token.trim();
    if (!t) return false;
    const slash = t.indexOf('/');
    let base = t;
    if (slash !== -1) {
      const step = Number(t.slice(slash + 1));
      if (!Number.isInteger(step) || step < 1) return false;
      base = t.slice(0, slash);
    }
    if (base === '*') continue;
    if (base.includes('-')) {
      const [a, b] = base.split('-', 2).map(Number);
      if (!Number.isInteger(a) || !Number.isInteger(b) || a < lo || b > hi || a > b) return false;
    } else {
      const v = Number(base);
      if (!Number.isInteger(v) || v < lo || v > hi) return false;
    }
  }
  return true;
}

function isValidCronExpr(expr) {
  if (typeof expr !== 'string') return false;
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const ranges = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];
  return parts.every((p, i) => isValidCronField(p, ranges[i][0], ranges[i][1]));
}

function validateAutomation(input, state) {
  const name = typeof input?.name === 'string' ? input.name.trim() : '';
  if (!name) return { ok: false, reason: 'an automation needs a name', carveOut: false };
  if (!isValidCronExpr(input?.schedule)) {
    return { ok: false, reason: `invalid cron schedule: ${JSON.stringify(input?.schedule)}`, carveOut: false };
  }
  if (!Array.isArray(state.agents) || !state.agents.some((a) => a.id === input.agentId)) {
    return { ok: false, reason: `unknown agent ${input?.agentId}`, carveOut: false };
  }
  if (input.channelId !== 'conv-build-room') {
    return { ok: false, reason: 'automations run only in conv-build-room', carveOut: false };
  }
  const target = typeof input?.target === 'string' ? input.target.trim() : '';
  if (!target) return { ok: false, reason: 'an automation needs a target prompt', carveOut: false };
  if (target.length > 2000) {
    return { ok: false, reason: 'target prompt is too long (max 2000 chars)', carveOut: false };
  }
  if (AUTOMATION_CARVE_OUT.test(`${name} ${target}`)) {
    return {
      ok: false,
      reason: 'refused: the proposal spends money, publishes publicly, releases, or deletes — that needs the Reviewer, not an automation',
      carveOut: true,
    };
  }
  return { ok: true };
}

function isLocalhost(req) {
  const addr = req.socket?.remoteAddress ?? '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}


/* ===========================================================================
 * /chat idempotency + progress checkpointing (lossless-work bylaw,
 * Dec 17, 2026).
 *
 * Before this, a /chat dispatch existed only in memory: kill the
 * endpoint (or the runner, whose reply then never lands) mid-tool-loop
 * and the whole transcript was gone, while tool side effects already
 * performed stayed performed. The runner's resume then re-ran the
 * prompt from scratch, duplicating those side effects.
 *
 * Now the runner sends an idempotency key per logical dispatch. The
 * endpoint checkpoints progress (steps + last observation) durably as
 * the loop runs, and stores the final reply durably BEFORE responding.
 * A repeat of the same key returns the stored reply without touching
 * the provider or tools; a repeat after a kill resumes with the
 * checkpointed progress noted in the prompt. A known failure keeps its
 * progress but may re-run under the same key. Entries are pruned to
 * the newest 200 / 7 days. All store writes are best-effort logged —
 * a dedupe-store failure must not break dispatch, it only reopens the
 * duplicate window the runner's ledger still bounds.
 * ========================================================================= */
const CHAT_DEDUPE_MAX = 200;
const CHAT_DEDUPE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const chatInFlight = new Map(); // key -> Promise<entry|null> settling with the first dispatch

export function loadChatDedupe() {
  try {
    const parsed = JSON.parse(readFileSync(CHAT_DEDUPE_PATH, 'utf-8'));
    return Array.isArray(parsed) ? parsed.filter((e) => e && typeof e.key === 'string') : [];
  } catch {
    return [];
  }
}

export function saveChatDedupe(entries) {
  const cutoff = Date.now() - CHAT_DEDUPE_TTL_MS;
  const kept = entries
    .filter((e) => (e.updatedAt ?? 0) >= cutoff || e.status === 'in-flight')
    .slice(-CHAT_DEDUPE_MAX);
  writeFileDurableSync(CHAT_DEDUPE_PATH, JSON.stringify(kept, null, 2) + '\n');
  return kept;
}

export function chatDedupeGet(key) {
  return loadChatDedupe().find((e) => e.key === key) ?? null;
}

export function chatDedupePut(entry) {
  try {
    const entries = loadChatDedupe().filter((e) => e.key !== entry.key);
    entries.push({ ...entry, updatedAt: Date.now() });
    saveChatDedupe(entries);
  } catch (err) {
    log(`chat dedupe store FAILED for key=${entry.key}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
  if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        ok: true,
        service: 'teamz-agent',
        upstream: KEYED ? 'pollinations keyed (gen.pollinations.ai)' : 'pollinations anonymous (openai-fast)',
        model: MODEL,
        providers: loadRegistry().providers.map((p) => ({
          id: p.id,
          name: p.name,
          model: p.model,
          keyless: p.keyless,
          keyEnv: p.keyEnv ?? null,
          validatedAt: p.validatedAt,
          lastValidated: p.lastValidated,
        })),
        tools: TOOL_NAMES,
        maxToolIterations: MAX_TOOL_ITERATIONS,
        spawnCap: SPAWN_GATE.max,
        spawnActive: SPAWN_GATE.active,
        spawnQueued: SPAWN_GATE.queued,
        chatCap: CHAT_GATE.max,
        chatActive: CHAT_GATE.active,
        chatQueued: CHAT_GATE.queued,
        anonymousTierNote: KEYED
          ? 'keyed: no per-IP spacing, full tool loop available'
          : 'anonymous: 50s gap between upstream calls, at most 1 tool iteration per dispatch',
        time: new Date().toISOString(),
      }),
    );
    return;
  }
  if (req.method === 'GET' && url.pathname === '/usage') {
    // Today's token totals (UTC date), overall and by provider and by
    // agent. Read-only; CORS enabled like /runner-state so the UI can
    // fetch it cross-port. A missing file means no calls yet today.
    res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
    res.end(JSON.stringify(getUsageDay()));
    return;
  }
  if (req.method === 'POST' && url.pathname === '/automations') {
    if (!isLocalhost(req)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'automations may only be created from localhost' }));
      return;
    }
    try {
      const raw = await readBody(req);
      let input;
      try {
        input = JSON.parse(raw);
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: 'invalid JSON body' }));
        return;
      }
      let state;
      try {
        state = loadRunnerStateJson();
      } catch (err) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: `cannot read runner state: ${err instanceof Error ? err.message : String(err)}` }));
        return;
      }
      const check = validateAutomation(input, state);
      if (!check.ok) {
        log(`automations: refused — ${check.reason}`);
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: check.reason, carveOut: check.carveOut, routeTo: check.carveOut ? 'reviewer' : 'fix-and-retry' }));
        return;
      }
      const job = {
        id: `cron-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        name: input.name.trim(),
        schedule: input.schedule.trim().replace(/\s+/g, ' '),
        type: 'prompt',
        target: input.target.trim(),
        enabled: true,
        agentId: input.agentId,
        channelId: input.channelId,
        lastRunAt: null,
        runs: [],
      };
      state.cronJobs = [...(state.cronJobs ?? []), job];
      saveRunnerStateJson(state);
      log(`automations: created ${job.id} "${job.name}" (${job.schedule}, agent ${job.agentId})`);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, job }));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(`automations FAILED: ${message}`);
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: message }));
    }
    return;
  }
  if (req.method === 'OPTIONS' && url.pathname === '/runner-state') {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }
  if (req.method === 'GET' && url.pathname === '/runner-state') {
    try {
      const runner = readRunnerState();
      res.writeHead(200, { 'Content-Type': 'application/json', ...CORS_HEADERS });
      res.end(
        JSON.stringify({
          ok: true,
          service: 'teamz-agent',
          runner,
          time: new Date().toISOString(),
        }),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      log(`runner-state FAILED: ${message}`);
      res.writeHead(502, { 'Content-Type': 'application/json', ...CORS_HEADERS });
      res.end(JSON.stringify({ ok: false, error: `could not read runner state: ${message}` }));
    }
    return;
  }
  if (req.method !== 'POST' || url.pathname !== '/chat') {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'not found; POST /chat' }));
    return;
  }
  await CHAT_GATE.acquire();
  let chatGateReleased = false;
  const releaseChatGate = () => {
    if (chatGateReleased) return;
    chatGateReleased = true;
    CHAT_GATE.release();
  };
  res.on('close', releaseChatGate);
  const startedAt = Date.now();
  const deadline = startedAt + DISPATCH_DEADLINE_MS;
  // Retained across the try/catch so a rate-limited failure can record
  // the original request for the runner's rescue resend.
  let agent = {};
  let channelId = '?';
  let retainedPrompt = '';
  let providerId = 'pollinations';
  // Idempotency (lossless-work bylaw): settled in the finally below so a
  // concurrent duplicate waits for this dispatch instead of re-running it.
  let idempotencyKey = null;
  let settleInFlight = null;
  try {
    const raw = await readBody(req);
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'invalid JSON body' }));
      return;
    }
    agent = body?.agent ?? {};
    channelId = body?.channel?.id ?? '?';
    idempotencyKey =
      typeof body?.idempotencyKey === 'string' && body.idempotencyKey ? body.idempotencyKey : null;
    if (idempotencyKey) {
      const prior = chatDedupeGet(idempotencyKey);
      if (prior?.status === 'done' && typeof prior.reply === 'string') {
        // This logical dispatch already completed; its reply was lost
        // with a killed runner. Return the stored reply — no provider
        // call, no tool side effects repeated.
        log(`POST /chat dedupe hit key=${idempotencyKey} agent=${agent?.name ?? '?'} — returning stored reply`);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ reply: prior.reply, deduped: true, partial: prior.partial === true }));
        return;
      }
      if (chatInFlight.has(idempotencyKey)) {
        const settled = await chatInFlight.get(idempotencyKey);
        if (settled?.status === 'done' && typeof settled.reply === 'string') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ reply: settled.reply, deduped: true, partial: settled.partial === true }));
          return;
        }
        // First attempt failed known; fall through and run this one.
      }
      chatInFlight.set(
        idempotencyKey,
        new Promise((resolvePromise) => {
          settleInFlight = resolvePromise;
        }),
      );
      if (prior && (prior.steps ?? 0) > 0 && Array.isArray(body?.messages) && body.messages.length > 0) {
        // Orphaned/failed prior attempt: its tool side effects may
        // already have happened. Tell the model what was checkpointed
        // so it verifies instead of blindly repeating them.
        const last = body.messages[body.messages.length - 1];
        if (last && typeof last.content === 'string') {
          last.content +=
            `\n\n[resumed dispatch: a previous attempt at this exact task was interrupted after ` +
            `${prior.steps} tool step(s). Last checkpointed observation: ` +
            `${String(prior.lastObservation ?? '').slice(0, 800)} ` +
            `Verify what already took effect before repeating any side-effecting tool call.]`;
        }
      }
      chatDedupePut({
        key: idempotencyKey,
        status: 'in-flight',
        agentId: agent?.id ?? '',
        startedAt: prior?.startedAt ?? Date.now(),
        steps: prior?.steps ?? 0,
        lastObservation: prior?.lastObservation ?? '',
        attempts: (prior?.attempts ?? 0) + 1,
      });
    }
    providerId = typeof agent?.provider === 'string' && agent.provider ? agent.provider : 'pollinations';
    retainedPrompt = (body?.messages ?? []).map((m) => m?.content ?? '').join('\n').slice(0, 4000);
    const prompt = retainedPrompt.slice(0, 120);
    log(`POST /chat agent=${agent?.name ?? '?'} provider=${providerId} channel=${channelId} skills=${Array.isArray(agent?.skills) ? agent.skills.length : 0} permissions=${Array.isArray(agent?.permissions) ? agent.permissions.length : 0} prompt="${prompt}"`);
    const baseMessages = toOpenAiMessages(agent, body?.messages);
    if (baseMessages.length < 2) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'no user message in request' }));
      return;
    }
    // Per-agent iteration budget (Jesse, Nov 28, 2026): the Orchestrator
    // runs at 50 because the 25 default kept cutting its triage runs off
    // mid-room-read. Every other agent keeps the 25 default. The
    // *stated* budget goes into the system prompt so the agent knows it
    // and can conserve calls (Jesse, Nov 28, 2026); the *enforced*
    // budget is what the loop actually allows, and may be larger than
    // the stated one (Jesse, Dec 4, 2026 — implement runs 500
    // enforced / 100 stated).
    const { enforced: effectiveMaxIterations, stated: statedMaxIterations } =
      resolveIterationBudgets(agent, retainedPrompt);
    // Team brain (teamz #26): load the agent's self-model + memories
    // before the loop, so the run starts warm. Best-effort — a failed
    // load leaves the prompt unchanged.
    const teamMemory = await loadTeamMemory(agent, retainedPrompt);
    // Per-job read scoping (Jesse, Dec 4, 2026 — the tool-call leak):
    // derive ONE scope for this dispatch from the brief text (which
    // quotes the design/build outputs naming the files to change),
    // stage-gated to implement via the job record in runner state.
    // Best-effort throughout: any failure yields NO scope and the
    // dispatch proceeds unscoped, exactly as before.
    let readScope = null;
    try {
      const dispatchText = (body?.messages ?? []).map((m) => m?.content ?? '').join('\n');
      const dispatchJobId = jobIdFromDispatchText(dispatchText);
      if (dispatchJobId) {
        const dispatchState = loadRunnerStateJson();
        readScope = readScopeForJob(dispatchText, dispatchJobId, dispatchState);
      }
    } catch {
      readScope = null;
    }
    if (readScope) {
      log(`read scope: agent=${agent?.name ?? '?'} job scoped to ${readScope.dirs.join(', ')}`);
    }
    const extraPromptBlocks = [];
    if (teamMemory.text) {
      extraPromptBlocks.push(
        `## Team memory\nThese are facts the team already verified and stored in mem20. Use them directly instead of searching again — if they answer the question, answer from them and say so. Do not contradict them without new evidence.\n\n${teamMemory.text}`,
      );
    }
    const scopeBlock = readScopePromptBlock(readScope);
    if (scopeBlock) extraPromptBlocks.push(scopeBlock);
    const toolSystemPrompt = buildToolSystemPrompt(agent, statedMaxIterations, extraPromptBlocks);
    // Context accounting (teamz #30): what this dispatch sends, by
    // section — the measurement the drop is judged against. The sizes
    // ride along in the usage fact stored in mem20.
    const contextSizes = dispatchContextSizes({
      systemPrompt: toolSystemPrompt,
      memoryText: teamMemory.text,
      prompt: retainedPrompt,
      toolsChars: JSON.stringify(OPENAI_TOOLS).length,
    });
    log(
      `context: agent=${agent?.name ?? '?'} system=${contextSizes.system} memory=${contextSizes.memory} prompt=${contextSizes.prompt} tools=${contextSizes.tools} total=${contextSizes.total}`,
    );

    // One propose call = one upstream LLM call. The loop transcript is
    // rebuilt on top of the original conversation. Native turns
    // (teamz #23) are rendered as real tool-call history — the
    // assistant message carrying its tool_calls, then a `tool` role
    // message with the observation — so the provider's native
    // machinery works turn after turn. Text turns keep the old shape
    // (assistant content, tool observation as a user turn) for the
    // JSON-fallback path. Routed by the agent's assigned provider
    // (callUpstream), not hardcoded to Pollinations. Each call's token
    // usage is recorded into the daily aggregate (best-effort; a failed
    // record never breaks the dispatch) and summed here for the reply
    // log line.
    const dispatchUsage = { prompt: 0, completion: 0, total: 0, calls: 0 };
    const propose = async (observations, priorActions, turns) => {
      const msgs = [{ role: 'system', content: toolSystemPrompt }];
      for (const m of baseMessages.slice(1)) msgs.push(m);
      if (Array.isArray(turns) && turns.length) {
        for (const turn of turns) {
          if (turn.toolCalls?.length) {
            msgs.push({
              role: 'assistant',
              content: turn.content || '',
              tool_calls: turn.toolCalls.map((c) => ({
                id: c.id,
                type: 'function',
                function: { name: c.name, arguments: c.arguments },
              })),
            });
            if (turn.observation != null) {
              msgs.push({ role: 'tool', tool_call_id: turn.toolCalls[0].id, content: turn.observation });
            }
          } else {
            msgs.push({ role: 'assistant', content: turn.content });
            if (turn.observation != null) msgs.push({ role: 'user', content: turn.observation });
          }
        }
      } else {
        for (let i = 0; i < priorActions.length; i++) {
          msgs.push({ role: 'assistant', content: priorActions[i] });
          if (i < observations.length) msgs.push({ role: 'user', content: observations[i] });
        }
      }
      // Only the tools this agent may call are declared to the model
      // (Dec 1, 2026 — the 100-tool build): declaring all 114 would
      // blow the 14k free-API prompt cap and tell the model about
      // tools it is not allowed to use.
      const tools = openaiToolsFor(agent?.permissions);
      const result = await callUpstream(providerId, msgs, deadline, tools);
      if (typeof result === 'string') return { text: result, content: result, toolCalls: null };
      dispatchUsage.prompt += result.usage.prompt;
      dispatchUsage.completion += result.usage.completion;
      dispatchUsage.total += result.usage.total;
      dispatchUsage.calls += 1;
      recordUsage({ provider: providerId, agentId: agent?.id ?? '', usage: result.usage });
      return { text: result.text, content: result.content ?? '', toolCalls: result.toolCalls ?? null };
    };

    const result = await runToolLoop(propose, {
      maxIterations: effectiveMaxIterations,
      deadline,
      permissions: agent?.permissions,
      // Progress checkpoint: each tool step lands durably, so a kill
      // mid-loop resumes from evidence, not from zero.
      onStep: idempotencyKey
        ? (steps) => {
            const lastTool = [...steps].reverse().find((st) => st.action === 'tool');
            chatDedupePut({
              key: idempotencyKey,
              status: 'in-flight',
              agentId: agent?.id ?? '',
              startedAt,
              steps: steps.length,
              lastObservation: lastTool ? `[tool ${lastTool.tool}] ${String(lastTool.output ?? '').slice(0, 1200)}` : '',
              attempts: chatDedupeGet(idempotencyKey)?.attempts ?? 1,
            });
          }
        : undefined,
      // Caller identity for the tools that record who acted (room_write),
      // and the per-job read scope for repo_read / shell (Jesse, Dec 4,
      // 2026 — the tool-call leak; null when this dispatch is unscoped).
      toolCtx: { agentId: agent?.id, agentName: agent?.name, readScope },
    });
    // Team brain (teamz #26): write the run back after the reply is
    // sent — fire and forget, never delaying the response. Usage stats
    // go to mem20 for EVERY run (Jesse, Nov 29, 2026 — "twice the
    // value": the fleet beta-tests our own product, so mem20 gets real
    // use stats); the episodic memory only for runs that did real tool
    // work, so a bare chat reply does not become a memory.
    // Truth-check: the episodic record goes in FIRST and is read back
    // (storeTeamMemory verifies the store landed), and the usage line
    // then carries mem20_verified — so the next dispatch, the Reviewer,
    // or anyone recalling the usage line can see whether this run's
    // outcome is actually on record in mem20, instead of taking the
    // agent's word for it. Still fire-and-forget: the reply already
    // went out; a failed write-back never breaks it.
    const writeBack = async (outcome) => {
      let mem20Verified = 'unknown';
      const didWork = result.steps.some((s) => s.action === 'tool');
      if (didWork && result.text?.trim()) {
        const mem = await storeTeamMemory(agent, {
          summary: `${result.hitIterationLimit ? '[partial] ' : ''}${result.text}`,
          needsSelfModel: !teamMemory.hasSelfModel,
          missingNamespaces: teamMemory.missingNamespaces,
        });
        if (mem) mem20Verified = mem.verified ? 'true' : 'false';
      }
      storeTeamUsage(agent, {
        iterations: result.iterations,
        tools: result.steps.filter((s) => s.action === 'tool').map((s) => s.tool).join(',') || 'none',
        tokensIn: dispatchUsage.prompt,
        tokensOut: dispatchUsage.completion,
        ms: Date.now() - startedAt,
        outcome,
        missingNamespaces: teamMemory.missingNamespaces,
        sysChars: contextSizes.system,
        promptChars: contextSizes.prompt,
        mem20Verified,
      });
    };
    if (result.hitIterationLimit) {
      // Partial output (Jesse, Nov 28, 2026 — teamz #28): the loop burned
      // the whole iteration budget without finishing, but the work it did
      // is NOT thrown away. runToolLoop already returns the partial output
      // (the last tool observation); hand it back as the reply, marked
      // partial, so the stage completes with it and the next stage
      // continues from it instead of the job retrying from scratch. No
      // rate-limit event is recorded: this is not a provider quota wall,
      // so rescue must not move the agent. (Supersedes the Nov 28
      // kill-on-limit order, which discarded the partial work with a 502.)
      const partialMessage = `agent hit the ${effectiveMaxIterations}-iteration tool limit without finishing — returning partial output`;
      log(
        `reply PARTIAL agent=${agent?.name ?? '?'} iterations=${result.iterations} ms=${Date.now() - startedAt}: ${partialMessage}`,
      );
      if (idempotencyKey) {
        chatDedupePut({
          key: idempotencyKey, status: 'done', agentId: agent?.id ?? '', startedAt,
          steps: result.steps.length, reply: result.text.slice(0, 64000), partial: true,
          attempts: chatDedupeGet(idempotencyKey)?.attempts ?? 1,
        });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          reply: result.text,
          partial: true,
          hitIterationLimit: true,
          iterations: result.iterations,
        }),
      );
      writeBack('partial');
      return;
    }
    const ms = Date.now() - startedAt;
    const toolSteps = result.steps.filter((s) => s.action === 'tool').map((s) => s.tool).join(',') || 'none';
    log(`reply ok agent=${agent?.name ?? '?'} chars=${result.text.length} iterations=${result.iterations} tools=${toolSteps} tokens=${dispatchUsage.total} in=${dispatchUsage.prompt} out=${dispatchUsage.completion} calls=${dispatchUsage.calls} ms=${ms}`);
    if (idempotencyKey) {
      // Stored durably BEFORE responding: if the runner dies before
      // recording this reply, its resume dedupes to this exact text.
      chatDedupePut({
        key: idempotencyKey, status: 'done', agentId: agent?.id ?? '', startedAt,
        steps: result.steps.length, reply: result.text.slice(0, 64000), partial: false,
        attempts: chatDedupeGet(idempotencyKey)?.attempts ?? 1,
      });
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ reply: result.text }));
    writeBack('ok');
  } catch (err) {
    const ms = Date.now() - startedAt;
    const message = err instanceof Error ? err.message : String(err);
    log(`reply FAILED ms=${ms}: ${message}`);
    const rateLimited = /402|429|rate|limit|FREE_LIMIT/i.test(message);
    if (rateLimited && retainedPrompt) {
      // Record the event with the failed request retained, so the
      // runner's tick can wake the Provider Researcher and resend it.
      // Only claim it was recorded when the append actually succeeded.
      const recorded = recordRateLimitEvent({
        id: `rl-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
        ts: Date.now(),
        agentId: agent?.id ?? '',
        agentName: agent?.name ?? '?',
        channelId,
        prompt: retainedPrompt,
        provider: providerId,
        error: message.slice(0, 500),
      });
      if (recorded) {
        log(`rate-limit event recorded for agent=${agent?.name ?? '?'} provider=${providerId}`);
      }
    }
    res.writeHead(rateLimited ? 429 : 502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: message }));
    // A failed dispatch still spent tokens and time — its usage is real
    // use data, so it goes to mem20 too (outcome=failed). No episodic
    // memory: there is no reply to remember. Wrapped because the
    // failure may predate teamMemory/dispatchUsage, and the write-back
    // must never break the error reply.
    try {
      storeTeamUsage(agent, {
        iterations: 0,
        tools: 'none',
        tokensIn: dispatchUsage.prompt,
        tokensOut: dispatchUsage.completion,
        ms,
        outcome: 'failed',
        missingNamespaces: teamMemory.missingNamespaces,
        mem20Verified: 'unknown',
      });
    } catch {
      // The usage line is best-effort; the error reply already went out.
    }
    if (idempotencyKey) {
      const prior = chatDedupeGet(idempotencyKey);
      if (prior?.status !== 'done') {
        chatDedupePut({
          key: idempotencyKey, status: 'failed', agentId: agent?.id ?? '', startedAt,
          steps: prior?.steps ?? 0, lastObservation: prior?.lastObservation ?? '',
          attempts: prior?.attempts ?? 1, error: message.slice(0, 500),
        });
      }
    }
  } finally {
    if (idempotencyKey && settleInFlight) {
      chatInFlight.delete(idempotencyKey);
      settleInFlight(chatDedupeGet(idempotencyKey));
    }
  }
});

// Only listen when run directly (`node agent.mjs`). Importing the module
// (for tests) does not start the server.
const isMain =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  server.listen(PORT, HOST, () => {
    log(
      `teamz-agent listening on http://${HOST}:${PORT} (upstream: Pollinations ${KEYED ? 'keyed' : 'anonymous'}, model ${MODEL}, tools: ${TOOL_NAMES.join(', ')})`,
    );
  });
}

export { server };

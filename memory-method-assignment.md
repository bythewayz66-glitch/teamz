# Memory-method assignment (teamz #33) — DRAFT, prepared Nov 29, 2026

Source: ~/workspace/teamz/memory-methods.md (9 MCP-usable methods verified
against mem20 code @ c04a523). This file is the assignment plan only — no
code changed yet. Implementation waits on the #27 suite + deploy.

## Design

- Each agent group gets ONE primary memory method. The method decides how
  the agent stores its own work AND how it recalls its own past work.
- The shared team namespace (`mem20agentz:teamz-team`) keeps being written
  by ALL agents — it is the fleet's common record, not a method. The
  diversity lives in the per-agent records.
- Hybrid recall (`memory_recall_hybrid`) is the fallback recall for every
  group (it subsumes ledger + semantic, so assigning it as a primary
  would blur the diversity).
- `cog_working_memory` is a reasoning aid inside a run, not a storage
  method — any agent may use it, it is not assigned.
- Sensory ingest is a write method for file-handling agents (document /
  code readers), reading back through ledger / semantic / hybrid.

## The 7 methods

1. **ledger** — `memory_store` + `memory_recall` (baseline; note:
   `memory_recall` ignores the query text, returns the category's facts).
2. **namespaces** — `memory_shared_store` + `memory_shared_recall`
   (the current team-brain method).
3. **self-model** — `self_model_create` + `self_model_get` (+
   `self_model_reflect`).
4. **semantic** — `memory_recall_semantic` (write via `memory_store`).
5. **graph** — `memory_recall_graph` + `memory_graph_traverse`
   (write via `memory_store`).
6. **simulated** — `memory_simulate_store` + `memory_promote` +
   `memory_list_simulated` (hypotheses staged, promote only verified).
7. **pinned** — `memory_pin_block` + `memory_get_pinned_block` +
   `memory_list_pinned_blocks` (durable reference facts; block_id per
   agent, e.g. `runbook:<agent-id>`).

## Profile → method (107 agents)

| Profile | Count | Method | Why |
|---|---|---|---|
| engineer | 38 | graph | Code work is entity relationships (files, functions, modules); exercises the graph index |
| researcher | 16 | semantic | Recall by meaning/similarity, not keyword |
| business | 13 | simulated | Forecasts and hypotheses — stage them, promote only the verified ones |
| writer | 10 | ledger | Content production; topic recall is the baseline |
| leadership | 6 | self-model | Decision tier; identity and capabilities matter most |
| governance | 6 | pinned | Rules, decisions, gates — durable reference facts |
| assistant | 5 | namespaces | Generalists; keep the current team-brain method |
| prompt | 4 | semantic | Wording iteration is similarity work |
| support | 3 | ledger | Answers from past cases; topic recall |
| mem20 | 2 | graph | Work on the memory system itself; entity relationships |
| orchestrator | 1 | self-model | Decision tier |
| reviewer | 1 | self-model | Decision tier |
| triage | 1 | namespaces | Generalist routing; keep the team-brain method |
| keymaster | 1 | pinned | Keys and references — durable reference facts |

Method totals: graph 40, semantic 20, ledger 13, simulated 13, self-model 8,
pinned 7, namespaces 6. Sum: 107.

## Implementation notes (for the build)

- A `memoryMethod` field per agent in the roster files, carried through
  `loadRunnerState` / `buildAgentRequest` — the same layers that dropped
  skills/permissions in #24, so verify the carry-through the same way
  (live-state spot-check after deploy; the old bundle strips unknown
  fields within a tick).
- The endpoint's team-brain load/store switches on the agent's method.
  Methods that are read-only (semantic, graph) write via `memory_store`;
  simulated writes via `memory_simulate_store` and reads via
  `memory_list_simulated`; pinned writes via `memory_pin_block` with a
  per-agent `block_id` and reads via `memory_get_pinned_block` /
  `memory_list_pinned_blocks`.
- The bridge `batch` path must accept the per-method call lists (same
  one-spawn pattern as #26).
- Prerequisite: mem20 #475 (shared-recall whole-query substring filter)
  or the namespaces group keeps missing its own facts.
- Do NOT assign: skill transfer, personal cognitive search, counterfactual
  sim (real code, no MCP tools), episodic graph, fault containment,
  time machine (no working surface).

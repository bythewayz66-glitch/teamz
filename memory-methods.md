# mem20 memory storage & retrieval systems — verified from code

Repo: `~/workspace/mem20`, branch main @ `c04a523`. Every system below was
checked against the actual tool registration (`self.tools[...]`) and handler
(`async def _<tool>`) in the cited file — not against docs. All of the
registered tools live in the MCP server class (`mcp/server.py`,
`Mem20MCPServer` inherits `MemoryToolsMixin`, `CognitiveToolsMixin`,
`EnhancedMemoryToolsMixin`, `MemoryEngineToolsMixin`, plus the `*z` mixins),
so "registered" means reachable through `tools/list` / `tools/call`.

One shared backend underlies most of these: the grounded-fact ledger
(`memory_engine/memory.py`: `remember` / `recall`, store dir
`$MEM20_STORE_PATH` or `~/.mem20/store`, `ledger.jsonl` + `memories.json`).
Systems are distinct below by **storage shape or retrieval method**, not by
tool name — three different recalls over the same ledger are three different
retrieval methods, but one store.

## 1. Grounded-fact ledger (the base store)

**What it stores:** grounded facts — `{topic, content, tags, actor,
epistemic_status, confidence}` rows in the append-only ledger, each with an
epistemic label (`observed` / `inferred` / `user_stated` / `agent_generated` /
`hypothesis` / `imagined` / `unlabeled`). This is what everything else reads.

**Write** — `memory_store` (`mcp/memory_tools.py:914`), required:
`content`, `epistemic_status`; optional `category` (becomes the topic),
`tags` (comma-separated). Handler calls `remember()`.

**Read** — `memory_recall` (`mcp/memory_tools.py:945`), required: `query`;
optional `category`, `limit` (default 10). Handler calls
`recall(topic=category, k=limit)`. Also `memory_engine_recall`
(`mcp/tools/memory_engine_tools.py:75`), no required args; optional
`topic`, `tags`, `k` (default 5), `include_simulated` — same ledger, returns
rows with the epistemic label intact. Supporting tools (same ledger, no
separate store): `memory_probe` (required: `entity` — substring filter on
content), `memory_reason` (`entities`), `memory_related` (`entity`),
`memory_entity_extract` (`text`), `memory_feedback` (`fact_id`, `action`),
`memory_set_epistemic_status` (`fact_id`, `status`),
`memory_assess_confidence` (`fact_id`, `confidence`),
`memory_detect_gaps` (`topic`), `memory_self_audit` (no args),
`memory_audit_contamination` (no args), `memory_label_coverage` (no args),
`memory_backfill_labels` (no args), `memory_epistemic_veto` (`fact_ids`),
`memory_engine_veto` (`fact_ids`), `memory_engine_guard` (`fact_ids`),
`memory_engine_health` (no args), `memory_engine_subsystem` (`name`),
`memory_status` (`topic`).

**Namespace/ownership:** none — one shared ledger. Any caller can read and
write any topic. The epistemic label is the only trust signal.

**Limits:** `memory_recall` **ignores the query text** — it returns the
category/topic's facts regardless of what `query` says. `memory_probe` /
`memory_reason` filter by substring on content.

## 2. Shared namespaces (ACL'd memory scopes)

**What it stores:** facts in an isolated namespace, recorded under topic
`namespace:<name>` in the ledger, with an access-control record (owner +
ACL) stored as a metadata fact.

**Write** — `memory_shared_store` (`mcp/memory_tools.py:1832`), required:
`namespace`, `content`, `epistemic_status`; optional `tags`
(comma-separated), `actor` (default `agent`). Returns `✅ Stored in shared
namespace: ...` or an error **string** (not an MCP error).

**Read** — `memory_shared_recall` (`mcp/memory_tools.py:1867`), required:
`namespace`, `query`; optional `actor`, `k` (default 10).

**Setup** — `memory_namespace_create` (required: `namespace`; optional
`owner`, `actor`, `acl` — object mapping actor → `read`/`write`/`admin`),
`memory_namespace_list` (no args),
`memory_engine_namespace` (`mcp/tools/memory_engine_tools.py:203`,
required: `agent` — returns the namespace an agent owns, naming rule
`mem20agentz:<name with spaces → dashes>`, from
`mem20agentz/profiles.py:namespace_for`).

**Namespace/ownership:** the owner gets `admin` automatically; the ACL maps
actor → rank (`read` 1, `write` 2, `admin` 3) and `"*"` is a wildcard. A
namespace must be created before it can be read or written ("namespace does
not exist; create it with memory_namespace_create first"). The Teamz team
namespace `mem20agentz:teamz-team` is owner `teamz`, ACL `{"*": "write"}`.

**Limits:** **the recall filter is a whole-query substring match**
(`mcp/memory_tools.py`: `filtered = [r for r in results if query.lower() in
r.get('content', '').lower()]`) — a full-sentence query matches nothing; a
single keyword matches. Filed as mem20 #475. Failures come back as prose
(`Access denied: ...`, `No memories found in namespace: ...`), not errors,
so callers must parse the text.

## 3. Self-model (per-identity persistent model)

**What it stores:** an agent's persistent self-model — identity, capabilities
(array of strings), values (array of strings), history — keyed by identity
slug, with an owner-registration guard (an identity with existing records
cannot be claimed by another actor).

**Write** — `self_model_create` (`mcp/memory_tools.py:1945`), required:
`identity`; optional `capabilities`, `values`, `actor`.

**Read** — `self_model_get` (required: none; optional `identity`, `k` —
omit `identity` to list the registry), `self_model_reflect`
(required: none; optional `identity`, `focus` — metacognitive reflection
on capabilities, gaps, belief updates).

**Namespace/ownership:** per-identity, not per-namespace. The `actor` must
be the owner of the identity or an authorised delegate. This is the system
the Teamz team brain uses for each agent's self-model.

**Limits:** none found in the handler beyond the identity guard. No
namespace ACL — the identity itself is the boundary.

## 4. Semantic (vector) retrieval

**What it stores:** nothing new — it is a retrieval method over the ledger
using embeddings (`memory_engine/memory.py:3678`, `recall_semantic`;
vectors rebuilt by `rebuild_vectors`).

**Write:** none (vectors are built from ledger rows; no separate vector
write tool).

**Read** — `memory_recall_semantic` (`mcp/memory_tools.py:1012`), required:
`query`; optional `k` (default 5), `topic`, `tags` (comma-separated),
`rerank` (default true). Handler calls `recall_semantic(query, k, topic,
tags)` — pure vector search with optional cross-encoder reranking.

**Namespace/ownership:** same as the ledger (none).

**Limits:** read-only. Embedding-model availability is assumed by the
handler; if the vector index is stale it returns whatever the index holds.

## 5. Hybrid retrieval (BM25 + vector, RRF)

**What it stores:** nothing new — retrieval over the ledger combining BM25
keyword search and vector search with reciprocal-rank fusion.

**Write:** none (same as #4).

**Read** — `memory_recall_hybrid` (`mcp/memory_tools.py:1042`), required:
`query`; optional `k` (default 5), `topic`, `tags`, `alpha` (default 0.5,
BM25/vector balance), `rerank` (default true). Handler calls
`recall_hybrid(query, k, topic, tags, alpha)`
(`memory_engine/memory.py:3778`).

**Namespace/ownership:** same as the ledger (none).

**Limits:** read-only. The most complete recall (lexical + semantic), but
no way to write through it.

## 6. Graph retrieval (entity graph)

**What it stores:** an entity graph (`memory_graph.json` in the store dir)
— entities extracted from ledger rows and edges between them. The index is
maintained incrementally: `remember()` calls `_add_to_graph_index(rec)`
(`memory_engine/memory.py:1501`); a broken index is recoverable with
`rebuild_graph()` (`:1655`).

**Write:** none directly — the graph is built from ledger writes (see #1).
No MCP tool writes a graph edge.

**Read** — `memory_recall_graph` (`mcp/memory_tools.py:1080`), required:
`entity`; optional `hops` (default 2), `max_results` (default 20),
`min_facts` (default 1), `topic`. Handler calls
`recall_graph(entity, hops, max_results, ...)`
(`memory_engine/memory.py:1543`), multi-hop traversal over the persisted
index. Also `memory_graph_traverse`
(`mcp/tools/enhanced_memory_tools.py:229`), required: `start_entity`;
optional `depth` (default 2), `direction` (`both` default) — BFS over
`memory_graph.json`, returns "Memory graph not available." when the file
does not exist.

**Namespace/ownership:** same as the ledger (none).

**Limits:** read-only; depends on the graph index file existing. If a
deployment never wrote through `remember()` (or the index build failed),
both tools report the graph as unavailable.

## 7. Simulated memory (hypothesis staging)

**What it stores:** simulated (not yet grounded) records in a separate
ledger, `simulated_ledger.jsonl`, with a TTL (default 30 days) and an
explicit promote-to-grounded path.

**Write** — `memory_simulate_store` (`mcp/memory_tools.py:1408`), required:
`topic`, `content`; optional `tags`, `epistemic_status`. Handler calls
`remember_simulated()` (`memory_engine/memory.py:2198`).

**Read** — `memory_list_simulated` (no args),
`memory_quarantine_simulated` (no args — lists quarantined simulated
records). **Promote** — `memory_promote` (required: `sim_id`), calls
`promote_simulated_to_grounded()` (`memory_engine/memory.py:2261`) — the
only way a simulated record becomes a grounded fact.

**Namespace/ownership:** none (separate ledger file, not namespaced).

**Limits:** simulated records expire (TTL); `memory_engine_recall` only
surfaces them when `include_simulated: true`. Promotion needs the `sim_id`
returned by the store call.

## 8. Pinned blocks (durable reference blocks)

**What it stores:** pinned blocks — a `block_id` → content mapping kept in
the store (`memory_engine/memory.py:403`, `pin_block`), for facts the agent
wants always at hand regardless of recall ranking.

**Write** — `memory_pin_block` (`mcp/memory_tools.py:1537`), required:
`block_id`, `content`; optional `reason`.

**Read** — `memory_get_pinned_block` (required: `block_id`),
`memory_list_pinned_blocks` (no required args).
**Delete** — `memory_unpin_block` (required: `block_id`).

**Namespace/ownership:** none — blocks are global by id. (Note: the pin
tools are the one memory family with a real delete path.)

**Limits:** no ACL, no per-agent scoping; a `block_id` collision overwrites.
The pin store is small by design — pinning everything defeats it.

## 9. Working memory (cognitive engine, non-persistent)

**What it stores:** nothing persistent — an in-call working-memory simulation
(hold, manipulate, transform information chunks under a capacity limit,
default 7 items), backed by `cognitive_engine.aworking_memory`
(`mcp/cognitive_tools.py:559`, engine in `mcp/cog/`).

**Write/read** — `cog_working_memory` (required: `operation`; optional
`items`, `transform_rule`, `capacity`). One tool does both: the caller
passes the items in and gets the transformed set back.

**Namespace/ownership:** none — call-scoped. Nothing is stored between
calls.

**Limits:** **not a storage system.** An agent cannot write a fact now and
read it back in a later dispatch through this tool. It is a reasoning aid
(chunking / transformation), not memory. Count it as a retrieval/manipulation
method only.

## 10. Sensory / file ingest (multi-modal write path into the ledger)

**What it stores:** nothing separate — it is a *write method* into the
ledger (#1): content is normalized per modality and stored under topic
`sensory:<modality>` with tags `sensory`, `<modality>`, `ingest`
(`memory_engine/ingest.py:37`, `ingest()`; `persist=True` writes via
`memory_engine.remember`).

**Write** — `memory_ingest_pdf` (required: `file_path`; optional `topic`,
`chunk_size` — PyMuPDF extract, chunked, one `remember()` per chunk),
`memory_ingest_image`, `memory_ingest_audio`, `memory_ingest_code` (all
required: `file_path`). The subsystem domain
`mem20sensorymemoryingestz.domain.ingest()` /
`ingest_batch()` (in
`candy/absorbed/mem20fabricz__mem20sensorymemoryingestz/mem20sensorymemoryingestz/domain.py`)
does the same thing but is **not** exposed as an MCP tool — only
`sensorymemoryingestz_status` / `sensorymemoryingestz_doctor` are.

**Read:** via the normal ledger recalls (#1, #4, #5) with topic
`sensory:<modality>` or the `sensory` tag.

**Namespace/ownership:** same as the ledger (none); modality is a topic,
not an ACL.

**Limits:** write-only as a distinct method; retrieval is the ledger's.
File paths must exist on the MCP server host.

## 11. Lifecycle / maintenance operations (not a separate store)

These read and mutate the ledger but are not a storage or retrieval system
of their own — listed so they are not mistaken for one:
`memory_consolidate`, `memory_decay` (writes back decayed relevance),
`memory_reinforce` (required: `memory_id`), `memory_cluster`,
`memory_timeline`, `memory_deduplicate`, `memory_export` (optional
`format`), `memory_import` (required: `file_path`),
`memory_triggers` (optional `action`, `trigger_name`, `event`,
`memory_query`), `memory_context_window` (required: `context`),
`memory_stats`, `memory_mood_tag` (required: `memory_id`; optional `mood`,
`intensity`), `memory_auto_consolidate`
(all in `mcp/tools/enhanced_memory_tools.py` except the last, in
`mcp/memory_tools.py:1234`). They operate on `memories.json` /
`ledger.jsonl` in the store dir.

## Systems that are NOT usable as agent memory methods today

These exist in code but have **no MCP tool** an agent can call (only
`*_status` / `*_doctor` probes), so they cannot be assigned to agents
until tools are added:

- **Skill memory transfer** — real functions in
  `memory_engine/skills.py` (`export_skill`, `import_skill`,
  `transfer_skill`, `list_transferred_skills`, `skills_health`) and a real
  domain (`mem20skillmemorytransferz/domain.py`). MCP surface is only
  `skillmemorytransferz_status` / `skillmemorytransferz_doctor`. An agent
  cannot export, import, or transfer a skill through MCP today.
- **Personal cognitive search** — real `cognitive_search()` in
  `memory_engine/search.py` (ranked search across grounded memory) and a
  real domain (`mem20personalcognitivesearchz/domain.py`). MCP surface is
  only `personalcognitivesearchz_status` /
  `personalcognitivesearchz_doctor`. Note: `memory_recall_hybrid` (#5) is
  the closest usable equivalent.
- **Counterfactual memory simulator** — real domain functions
  (`mem20simz/mem20simz/sims/mem20counterfactualmemorysimulatorz/domain.py`:
  `branch`, `replay`, `counterfactual`, `compare`,
  `outcome_probability`). MCP surface is only
  `counterfactualmemorysimulatorz_status` /
  `counterfactualmemorysimulatorz_doctor`.
- **Temporal / time-machine recall** — `recall_at(as_of=...)` exists in
  `memory_engine/memory.py:845` (recall facts as known at a past instant)
  and the substrate has `dream_lineage`, but **no MCP tool** exposes
  as-of recall. The subsystem `mem20memorytimemachinez` has **no
  domain.py** (confirmed: `__init__.py`, `__main__.py`, `tests` only).
- **Episodic memory graph** (`mem20episodicmemorygraphz`) — **no
  domain.py** and **no MCP tool file**. (Its absorbed copy has `store.py` /
  `ecosystem.py` / `runtime.py`, but nothing is wired to MCP.) Do not
  confuse with #6 (graph retrieval), which is a different, working system.
- **Fault containment cells** (`mem20faultcontainmentcellsz`) — **no
  domain.py**, no MCP tools.
- **Reward forge** (`mem20rewardforgez`) — domain exists but is reward
  shaping (`linear_reward`, `shaped_reward`, `normalize`,
  `reward_health`); **no `compress`**, and it is not a memory
  storage/retrieval system at all.

## Verdict on "7 different systems"

Jesse's count of 7 is **short of the real number**. Distinct,
MCP-usable storage/retrieval methods verified above: **9** (#1–#8 plus #10;
#9 working memory is a manipulation method, not storage). Three more real
systems exist only as code with no MCP tools (skill transfer, personal
cognitive search, counterfactual simulator), and three named subsystems
have no working surface at all (episodic graph, fault containment, time
machine). The corpus is small and narrow partly because agents have only
ever used #1 (and now #2/#3 via the team brain).

## Recommendation: the 7 to assign

Assign one method per agent group so the records are genuinely diverse
(different stores, different retrieval shapes, different failure modes):

1. **Ledger topic recall** (#1) — `memory_store` + `memory_recall`.
   The baseline. Every agent's facts land in the shared ledger; good for
   cross-agent search.
2. **Shared namespaces** (#2) — `memory_shared_store` +
   `memory_shared_recall`. Per-agent isolation + the team namespace.
   (Already the team brain's method; keep it for a subset, not all.)
3. **Self-model** (#3) — `self_model_create` + `self_model_get`.
   Identity and capabilities, not episodic facts. Every agent should have
   one, but assign it as a group's *primary* method to the Orchestrator /
   Reviewer tier, whose self-models matter most.
4. **Semantic recall** (#4) — `memory_recall_semantic` (write via
   `memory_store`). Meaning-based retrieval; records read back by sense
   rather than keyword — the most different recall shape from #1.
5. **Graph recall** (#6) — `memory_recall_graph` +
   `memory_graph_traverse` (write via `memory_store`). Entity-relationship
   retrieval; produces graph-shaped records and exercises the graph index.
6. **Simulated memory** (#7) — `memory_simulate_store` +
   `memory_promote` + `memory_list_simulated`. Hypothesis staging: agents
   record guesses as simulated, promote only the verified ones. This is
   the only method that distinguishes "might be true" from "is true" at
   write time.
7. **Pinned blocks** (#8) — `memory_pin_block` + `memory_get_pinned_block`
   + `memory_list_pinned_blocks`. Durable reference facts (runbooks,
   gate codes, decisions) that must survive recall ranking.

Hold in reserve / do not assign yet: **hybrid recall** (#5) — keep as the
fallback recall for every group, since it subsumes #1+#4 and would blur
the diversity if assigned as a primary; **working memory** (#9) — not
persistent, useful as a reasoning aid inside a run, not a storage method;
**sensory ingest** (#10) — assign to file-handling agents (document /
code readers) as their *write* method, reading back through #1/#4/#5.

Prerequisites before assigning: fix the shared-recall substring filter
(mem20 #475, already filed) or the namespace group will keep missing its
own facts; add MCP tools for skill transfer, personal cognitive search,
and counterfactual simulation if those three are wanted as methods — the
code is real, only the tool surface is missing. Do not assign episodic
graph, fault containment, or time-machine methods — they have no working
surface.

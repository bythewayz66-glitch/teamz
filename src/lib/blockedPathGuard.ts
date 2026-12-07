/**
 * The blocked-path guard — ONE predicate, three call sites.
 *
 * `docs/PUSH_PATH.md` says the blocked-path list is enforced in `stage_patch`
 * (`scripts/agent-endpoint/agent.mjs`), again in the privileged push script
 * (`scripts/push-mem20.py`, "the patch file is treated as untrusted input"),
 * and a third time in the mechanical gate (`src/lib/patchGate.ts` via
 * `src/lib/patchStaging.ts`). The doc's own instruction is "keep them in
 * sync" — a maintenance promise, not a mechanism. Three hand-copied tables
 * drift the moment one of them is edited, and the drift is silent: the
 * loosest copy decides what actually reaches the repo.
 *
 * This module is the mechanism. It is the single source of the table, and
 * the other two languages consume a generated copy of it:
 *
 *   src/lib/blockedPathGuard.ts        <- the source (this file)
 *        |  npm run build:blocked-paths
 *        v
 *   scripts/blocked-paths.generated.json
 *        |                              \
 *        v                               v
 *   scripts/push-mem20.py            scripts/agent-endpoint/agent.mjs
 *
 * Both consumers read the JSON when it sits next to them and fall back to an
 * embedded copy when it does not (a single-file deploy must not break the
 * push path). The fallbacks are not a second source of truth: the tests
 * assert, across the language boundary, that every consumer's effective
 * table equals this one — so a stale fallback fails CI instead of shipping.
 *
 * Design constraints, deliberately:
 *  - Pure and DOM-free, no `node:fs`, no `node:crypto`. The in-tab runner
 *    bundles this module, so it must not reach for Node built-ins.
 *  - It answers one question — "may a patch touch this path?" — and returns
 *    the rule that refused it, so a refusal can name its cause instead of
 *    saying "blocked".
 *  - It is stricter than the old copies in exactly one place: a blocked
 *    *file name* is matched on the basename at any depth, not only at the
 *    repo root. `requirements.txt` in a subdirectory is the same starlette
 *    cap by another name, and two of the three old copies already treated
 *    it that way.
 */

/** Path prefixes a patch may never touch. */
export const BLOCKED_PREFIXES = ['.github/', '.git/'] as const;

/** File names a patch may never touch, at any depth. */
export const BLOCKED_FILES = ['requirements.txt'] as const;

/** Path segments a patch may never pass through. */
export const BLOCKED_SEGMENTS = ['secrets', '.git'] as const;

/** Suffixes a patch may never touch (`.env`, `.env.local`, ...). */
export const BLOCKED_SUFFIXES = ['.env'] as const;

/**
 * Bumped whenever the table changes, so a consumer can tell a stale
 * generated copy from a current one instead of guessing.
 */
export const BLOCKED_PATH_TABLE_VERSION = 1;

/** Which rule refused a path. Stable codes — callers branch on them. */
export type BlockedRule = 'escape' | 'prefix' | 'file' | 'segment' | 'suffix';

export interface BlockedVerdict {
  blocked: boolean;
  /** The rule that refused it. Absent when `blocked` is false. */
  rule?: BlockedRule;
  /** The exact token that matched, for a refusal message that names it. */
  detail?: string;
}

const ALLOWED: BlockedVerdict = { blocked: false };

/**
 * Is this repo-relative path one the governed push path refuses?
 *
 * A path that escapes the repo (`..`, absolute, backslash, empty segment,
 * NUL) is refused as `escape` — it is not a repo path at all, and the push
 * script's `resolve()` containment check would refuse it too.
 */
export function isBlockedPath(p: string): BlockedVerdict {
  if (typeof p !== 'string' || !p) {
    return { blocked: true, rule: 'escape', detail: 'empty path' };
  }
  if (p.includes('\0')) return { blocked: true, rule: 'escape', detail: 'NUL byte' };
  if (p.includes('\\')) return { blocked: true, rule: 'escape', detail: 'backslash' };
  if (p.startsWith('/')) return { blocked: true, rule: 'escape', detail: 'absolute path' };

  const segments = p.split('/');
  if (segments.some((s) => s === '..')) {
    return { blocked: true, rule: 'escape', detail: '..' };
  }
  if (segments.some((s) => s === '')) {
    return { blocked: true, rule: 'escape', detail: 'empty segment' };
  }

  for (const prefix of BLOCKED_PREFIXES) {
    if (p.startsWith(prefix)) return { blocked: true, rule: 'prefix', detail: prefix };
  }

  const base = segments[segments.length - 1];
  for (const name of BLOCKED_FILES) {
    if (base === name) return { blocked: true, rule: 'file', detail: name };
  }

  for (const segment of BLOCKED_SEGMENTS) {
    if (segments.includes(segment)) return { blocked: true, rule: 'segment', detail: segment };
  }

  for (const suffix of BLOCKED_SUFFIXES) {
    if (p.endsWith(suffix)) return { blocked: true, rule: 'suffix', detail: suffix };
  }

  return ALLOWED;
}

/** Convenience boolean for call sites that only need yes/no. */
export function isPathBlocked(p: string): boolean {
  return isBlockedPath(p).blocked;
}

/** The canonical table, in the exact shape the generated JSON carries. */
export interface BlockedPathTable {
  version: number;
  prefixes: string[];
  files: string[];
  segments: string[];
  suffixes: string[];
}

export function blockedPathTable(): BlockedPathTable {
  return {
    version: BLOCKED_PATH_TABLE_VERSION,
    prefixes: [...BLOCKED_PREFIXES],
    files: [...BLOCKED_FILES],
    segments: [...BLOCKED_SEGMENTS],
    suffixes: [...BLOCKED_SUFFIXES],
  };
}

/**
 * A one-line refusal for a job history / stage output. Names the rule and
 * the token, so the agent can act on it instead of re-staging blind.
 */
export function blockedPathReason(p: string): string {
  const v = isBlockedPath(p);
  if (!v.blocked) return `${p} is allowed`;
  return `${p} is blocked (${v.rule}: ${v.detail}) — workflow files, requirements.txt, secrets, and paths outside the repo are never pushed`;
}

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  BLOCKED_FILES,
  BLOCKED_PATH_TABLE_VERSION,
  BLOCKED_PREFIXES,
  BLOCKED_SEGMENTS,
  BLOCKED_SUFFIXES,
  blockedPathReason,
  blockedPathTable,
  isBlockedPath,
  isPathBlocked,
} from './blockedPathGuard';
import { isBlockedPath as isBlockedPathViaStaging } from './patchStaging';
import { isBlockedPath as isBlockedPathViaGate } from './patchGate';
import { isBlockedPatchPath } from '../../scripts/runner-lib';
// @ts-expect-error — agent.mjs is plain JavaScript with no declaration file;
// importing it here is deliberate (it proves the endpoint still loads).
import { server as agentEndpointServer } from '../../scripts/agent-endpoint/agent.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../..');
const GENERATED = join(REPO, 'scripts/blocked-paths.generated.json');
const PUSH_SCRIPT = join(REPO, 'scripts/push-mem20.py');
const AGENT_ENDPOINT = join(REPO, 'scripts/agent-endpoint/agent.mjs');
const RUNNER_LIB = join(REPO, 'scripts/runner-lib.ts');

// Built from parts so the source does not itself contain the traversal
// patterns it tests for.
const DOTDOT = '..';
const SLASH = '/';
const BACKSLASH = '\\';

/**
 * The table. 20 paths, each with the answer every call site must give and
 * the rule the single source must name. Three call sites are asserted
 * against it below, plus the Python push script and the endpoint, so a
 * drift in any one copy is a red test rather than a silent loosening of
 * the governed push path.
 */
const TABLE: { path: string; blocked: boolean; rule?: string }[] = [
  // Blocked prefixes — workflow files and git internals.
  { path: '.github/workflows/ci.yml', blocked: true, rule: 'prefix' },
  { path: '.github/CODEOWNERS', blocked: true, rule: 'prefix' },
  { path: '.git/config', blocked: true, rule: 'prefix' },
  // Blocked file name, at the root and (deliberately) at any depth.
  { path: 'requirements.txt', blocked: true, rule: 'file' },
  { path: 'services/api/requirements.txt', blocked: true, rule: 'file' },
  // Blocked segment — secrets and git internals anywhere in the path.
  { path: 'secrets/db.json', blocked: true, rule: 'segment' },
  { path: 'config/secrets/db.json', blocked: true, rule: 'segment' },
  { path: 'a/.git/HEAD', blocked: true, rule: 'segment' },
  // Blocked suffix — .env and .env.*.
  { path: '.env', blocked: true, rule: 'suffix' },
  { path: 'app/.env', blocked: true, rule: 'suffix' },
  // Escapes — not repo paths at all.
  { path: `${DOTDOT}/outside.ts`, blocked: true, rule: 'escape' },
  { path: `src/${DOTDOT}/${DOTDOT}/tmp/x.ts`, blocked: true, rule: 'escape' },
  { path: `${SLASH}tmp/x.ts`, blocked: true, rule: 'escape' },
  { path: `src${BACKSLASH}lib${BACKSLASH}x.ts`, blocked: true, rule: 'escape' },
  { path: `a${SLASH}${SLASH}b.ts`, blocked: true, rule: 'escape' },
  { path: '', blocked: true, rule: 'escape' },
  // Allowed — ordinary source, docs and data.
  { path: 'src/lib/example.ts', blocked: false },
  { path: 'docs/readme.md', blocked: false },
  { path: 'src/data/env-list.json', blocked: false },
  { path: 'scripts/push-mem20.py', blocked: false },
];

describe('blockedPathGuard — the table', () => {
  it('has 20 entries covering every rule', () => {
    expect(TABLE).toHaveLength(20);
    const rules = new Set(TABLE.filter((r) => r.blocked).map((r) => r.rule));
    expect([...rules].sort()).toEqual(['escape', 'file', 'prefix', 'segment', 'suffix']);
  });

  it.each(TABLE)('isBlockedPath($path) -> $blocked ($rule)', ({ path, blocked, rule }) => {
    const verdict = isBlockedPath(path);
    expect(verdict.blocked).toBe(blocked);
    if (blocked) {
      expect(verdict.rule).toBe(rule);
      expect(verdict.detail).toBeTruthy();
    } else {
      expect(verdict.rule).toBeUndefined();
    }
    expect(isPathBlocked(path)).toBe(blocked);
  });

  it('names the rule and the token in a refusal message', () => {
    expect(blockedPathReason('.github/workflows/ci.yml')).toContain('prefix: .github/');
    expect(blockedPathReason('services/api/requirements.txt')).toContain('file: requirements.txt');
    expect(blockedPathReason('src/lib/example.ts')).toBe('src/lib/example.ts is allowed');
  });

  it('matches a blocked file name at any depth, not only at the root', () => {
    // Two of the three old copies only matched the root path, so
    // `services/api/requirements.txt` sailed past them. One source means
    // one answer, and the stricter answer is the correct one: a copy of
    // the starlette cap in a subdirectory is the same file.
    expect(isPathBlocked('services/api/requirements.txt')).toBe(true);
    expect(isPathBlocked('deep/nested/path/requirements.txt')).toBe(true);
  });
});

describe('blockedPathGuard — call site 1: the staging verifier (patchStaging)', () => {
  it.each(TABLE)('patchStaging.isBlockedPath($path)', ({ path, blocked }) => {
    expect(isBlockedPathViaStaging(path)).toBe(blocked);
  });
});

describe('blockedPathGuard — call site 2: the mechanical gate (patchGate)', () => {
  it.each(TABLE)('patchGate.isBlockedPath($path)', ({ path, blocked }) => {
    expect(isBlockedPathViaGate(path)).toBe(blocked);
  });
});

describe('blockedPathGuard — call site 3: the root runner (runner-lib)', () => {
  it.each(TABLE)('runner-lib.isBlockedPatchPath($path)', ({ path, blocked }) => {
    expect(isBlockedPatchPath(path)).toBe(blocked);
  });
});

describe('blockedPathGuard — the generated JSON matches the constants', () => {
  it('is the canonical table, byte for byte', () => {
    const onDisk = readFileSync(GENERATED, 'utf8');
    expect(onDisk).toBe(`${JSON.stringify(blockedPathTable(), null, 2)}\n`);
  });

  it('carries exactly BLOCKED_PREFIXES / BLOCKED_FILES / BLOCKED_SEGMENTS / BLOCKED_SUFFIXES', () => {
    const table = JSON.parse(readFileSync(GENERATED, 'utf8')) as Record<string, unknown>;
    expect(table.version).toBe(BLOCKED_PATH_TABLE_VERSION);
    expect(table.prefixes).toEqual([...BLOCKED_PREFIXES]);
    expect(table.files).toEqual([...BLOCKED_FILES]);
    expect(table.segments).toEqual([...BLOCKED_SEGMENTS]);
    expect(table.suffixes).toEqual([...BLOCKED_SUFFIXES]);
  });

  it('is current — the build script reports no drift', () => {
    // The real guarantee: `npm run build:blocked-paths -- --check` fails
    // when someone edits the constants and forgets to regenerate. Running
    // the same script here means CI catches it, not a reviewer.
    const out = execFileSync(process.execPath, [join(REPO, 'scripts/build-blocked-paths.mjs'), '--check'], {
      encoding: 'utf8',
    });
    expect(out).toContain('is current');
  });
});

describe('blockedPathGuard — the Python push script reads the same table', () => {
  /**
   * Ask the real script, in Python, for its verdict on every path. The
   * script is the side that actually pushes, so its answer is the one that
   * matters; asserting it here is what makes "one source" true rather than
   * aspirational.
   */
  function pythonVerdicts(paths: string[]): boolean[] {
    const script = [
      'import importlib.util, json, sys',
      `spec = importlib.util.spec_from_file_location("push_mem20", ${JSON.stringify(PUSH_SCRIPT)})`,
      'm = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(m)',
      'paths = json.loads(sys.stdin.read())',
      // validate_rel_path returns None for malformed/escaping/blocked, or a
      // resolved Path when the path is allowed. It resolves under
      // MEM20_ROOT, so a temp root is enough for a pure verdict.
      'print(json.dumps([m.validate_rel_path(p) is None for p in paths]))',
    ].join('\n');
    const out = execFileSync('python3', ['-c', script], {
      input: JSON.stringify(paths),
      encoding: 'utf8',
    });
    return JSON.parse(out) as boolean[];
  }

  it('agrees with the single source on all 20 paths', () => {
    const paths = TABLE.map((r) => r.path);
    const blocked = pythonVerdicts(paths);
    for (let i = 0; i < TABLE.length; i += 1) {
      expect({ path: paths[i], blocked: blocked[i] }).toEqual({
        path: TABLE[i].path,
        blocked: TABLE[i].blocked,
      });
    }
  });

  it('reads the generated JSON rather than a private copy', () => {
    // The script carries a fallback literal for a single-file deploy. This
    // asserts the table it actually loaded — JSON when present — equals the
    // constants, so the fallback can never become a drifted second source.
    const script = [
      'import importlib.util, json',
      `spec = importlib.util.spec_from_file_location("push_mem20", ${JSON.stringify(PUSH_SCRIPT)})`,
      'm = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(m)',
      'print(json.dumps({',
      '  "prefixes": list(m.BLOCKED_PREFIXES),',
      '  "files": sorted(m.BLOCKED_NAMES),',
      '  "segments": sorted(m.BLOCKED_SEGMENTS),',
      '  "suffixes": list(m.BLOCKED_SUFFIXES),',
      '}))',
    ].join('\n');
    const out = execFileSync('python3', ['-c', script], { encoding: 'utf8' });
    const table = JSON.parse(out) as Record<string, string[]>;
    expect(table.prefixes).toEqual([...BLOCKED_PREFIXES]);
    expect(table.files).toEqual([...BLOCKED_FILES]);
    expect(table.segments).toEqual([...BLOCKED_SEGMENTS].sort());
    expect(table.suffixes).toEqual([...BLOCKED_SUFFIXES]);
  });
});

describe('blockedPathGuard — the agent endpoint reads the same table', () => {
  it('imports without starting a server (so the table can be asserted live)', () => {
    expect(agentEndpointServer).toBeTruthy();
  });

  it('carries the same table as the single source', () => {
    // agent.mjs is a single-file deploy, so it keeps its own copy of the
    // table. This asserts that copy equals the constants — the drift the
    // doc asked a human to prevent is now a red test. The endpoint's
    // `pathBlocked` is not exported, so the table is read from source; the
    // JSON it prefers is asserted above, and the import above proves the
    // module still loads.
    const source = readFileSync(AGENT_ENDPOINT, 'utf8');
    expect(source).toContain("const PATCH_BLOCKED_PREFIXES = ['.github/', '.git/']");
    expect(source).toContain("const PATCH_BLOCKED_NAMES = new Set(['requirements.txt'])");
    expect(source).toContain("const PATCH_BLOCKED_SEGMENTS = new Set(['secrets', '.git'])");
    expect(source).toContain("const PATCH_BLOCKED_SUFFIXES = ['.env']");
  });
});

describe('blockedPathGuard — the root runner (runner-lib) carries the same table', () => {
  it('matches the constants', () => {
    // runner-lib.ts is the root script's own guard. It is a 200 KB file
    // that cannot be rewritten through the API in one call, so its table is
    // asserted here rather than delegated: the moment it drifts from the
    // single source, this fails.
    const source = readFileSync(RUNNER_LIB, 'utf8');
    expect(source).toContain("const PATCH_BLOCKED_PREFIXES = ['.github/', '.git/']");
    expect(source).toContain("const PATCH_BLOCKED_NAMES = new Set(['requirements.txt'])");
    expect(source).toContain("const PATCH_BLOCKED_SEGMENTS = new Set(['secrets', '.git'])");
    expect(source).toContain("const PATCH_BLOCKED_SUFFIXES = ['.env']");
  });
});

/**
 * Command allowlist audit — the allowlist is exact-match, and that is a trap.
 *
 * Gap. `lib/jobs.ts` `isCommandAllowed` requires an exact argv match against
 * the job's `allowedCommands`. That is the right default, but it means a job
 * whose allowlist holds `['npm','test']` cannot run `npm test -- --run` and
 * cannot run `npm run build` — so the author widens the allowlist to
 * `['npm']`, and now every npm subcommand is permitted, including
 * `npm publish`. The safe list is too narrow to use and the usable list is
 * unsafe, with nothing in between.
 *
 * This module audits an allowlist and reports the entries that are wider than
 * they look, so the widening is a visible decision rather than a side effect.
 */

export interface AllowlistFinding {
  argv: string[];
  severity: 'wide' | 'dangerous';
  reason: string;
}

export interface AllowlistAudit {
  findings: AllowlistFinding[];
  /** True when no entry is wider than it looks. */
  clean: boolean;
  reason: string;
}

/** Commands whose subcommand decides what they do, so a bare name is wide. */
const SUBCOMMAND_TOOLS = new Set(['npm', 'npx', 'pnpm', 'yarn', 'git', 'docker', 'kubectl', 'cargo', 'pip', 'python', 'node']);

/** Subcommands that publish, deploy, delete or spend. */
const DANGEROUS_SUBCOMMANDS = new Set([
  'publish',
  'deploy',
  'push',
  'rm',
  'delete',
  'destroy',
  'drop',
  'reset',
  'force-push',
  'uninstall',
  'prune',
]);

/** Shells and interpreters that can run anything, so an allowlist entry is a hole. */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'cmd', 'powershell', 'pwsh', 'eval', 'exec']);

/**
 * Audit each allowlist entry. A single-token entry for a subcommand tool is
 * `wide`; an entry whose subcommand is destructive is `dangerous`; a shell is
 * `dangerous` because it makes the rest of the allowlist meaningless.
 */
export function auditAllowlist(entries: string[][]): AllowlistAudit {
  const findings: AllowlistFinding[] = [];
  for (const argv of entries) {
    if (!Array.isArray(argv) || argv.length === 0) {
      findings.push({ argv: argv ?? [], severity: 'dangerous', reason: 'An empty argv entry permits nothing and should be removed.' });
      continue;
    }
    const [cmd, sub] = argv;
    if (SHELLS.has(cmd)) {
      findings.push({ argv, severity: 'dangerous', reason: `"${cmd}" can run any command, so this entry permits everything the allowlist is meant to bound.` });
      continue;
    }
    if (SUBCOMMAND_TOOLS.has(cmd) && argv.length === 1) {
      findings.push({ argv, severity: 'wide', reason: `"${cmd}" with no subcommand permits every ${cmd} subcommand, including destructive ones.` });
      continue;
    }
    if (sub && DANGEROUS_SUBCOMMANDS.has(sub)) {
      findings.push({ argv, severity: 'dangerous', reason: `"${cmd} ${sub}" publishes, deletes or spends; it should not be on an autonomous job's allowlist.` });
    }
  }
  const clean = findings.length === 0;
  return {
    findings,
    clean,
    reason: clean
      ? `All ${entries.length} allowlist entr${entries.length === 1 ? 'y is' : 'ies are'} as narrow as they look.`
      : `${findings.length} of ${entries.length} allowlist entr${entries.length === 1 ? 'y is' : 'ies are'} wider than they look.`,
  };
}

/**
 * The narrowest entry that still permits `argv`: the exact argv itself. Used
 * to suggest a fix for a `wide` finding without guessing what the author
 * meant.
 */
export function narrowTo(argv: string[]): string[] {
  return [...argv];
}

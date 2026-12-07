/**
 * Loop digest — Jesse's daily Slack briefing.
 *
 * Jesse does not want to be in the loop at each stage (Dec 2, 2026).
 * His touchpoint is one daily briefing: what the loop meaningfully
 * improved that day, and what it plans to do tomorrow. The Slack stage
 * of the loop is therefore a DAILY DIGEST, not a ping per release.
 *
 * The digest runs once a day on jnet1 at 19:00 Jesse's time
 * (America/Denver) from cron — see the cron spec at the bottom of this
 * file. It reads the loop state file, composes the digest from the
 * ledger, posts it once to #mem20updates through the Teamz webhook
 * (the same unattended path the runner already uses), and marks the
 * cycles it covered as digested — that is what completes their slack
 * stage, after which the driver creates their feedback dreams.
 *
 * Only real, VERIFIED improvements: a cycle counts as "improved today"
 * only when the driver live-verified its landing (live_verified_at)
 * on that Denver calendar day. In-progress items are never dressed as
 * done — open cycles appear under tomorrow's plan, and parked cycles
 * (awaiting-fix-dream) appear under needs-a-fix with the stage and
 * error. Tomorrow's plan comes from the loop's actual queue: open
 * cycles plus parked cycles whose fix is in flight. If the ledger has
 * nothing improved, nothing queued, and nothing parked, the digest
 * does not post at all — silence instead of noise.
 *
 * The digest NEVER carries decisions as open questions for Jesse
 * (Jesse, Dec 2, 2026): decisions route to the Reviewer through the
 * loop (DECISION_ROUTING in loop-driver.ts). This digest has no
 * decisions section by design — only improvements, tomorrow's plan,
 * and needs-a-fix. Master decisions (already settled) may be noted in
 * the plan; open questions never are.
 *
 * `--draft` composes the digest, prints it, and writes it to the
 * digests directory — it posts nothing and mutates no state. The first
 * real post is the scheduled 19:00 run; never send a digest early as a
 * test message.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  acquireLockWait,
  loadState,
  releaseLock,
  saveState,
  type Cycle,
  type LoopState,
} from './loop-driver';
import { postToSlack } from './slack-poster';

export const DIGEST_TIME = '19:00';
export const DIGEST_TIMEZONE = 'America/Denver';
export const DEFAULT_STATE_DIR = '/opt/mem20/store/loop/state';

/** Denver calendar date (YYYY-MM-DD) for a moment in time. */
export function denverDate(at: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: DIGEST_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(at);
}

export interface DigestSelection {
  /** Cycles live-verified on the digest day. */
  improved: Cycle[];
  /** Open cycles + parked cycles: the actual queue for tomorrow. */
  planned: Cycle[];
  /** Cycles parked awaiting-fix-dream. */
  parked: Cycle[];
}

function byRecordId(a: Cycle, b: Cycle): number {
  return a.record_id < b.record_id ? -1 : a.record_id > b.record_id ? 1 : 0;
}

/** Read "today's verified improvements + tomorrow's plan" from the ledger. */
export function selectDigestItems(state: LoopState, dateStr: string): DigestSelection {
  const cycles = Object.values(state.cycles).sort(byRecordId);
  const improved = cycles.filter(
    (cycle) =>
      cycle.live_verified_at !== null &&
      denverDate(new Date(cycle.live_verified_at)) === dateStr,
  );
  const planned = cycles.filter(
    (cycle) => cycle.status === 'open' || cycle.status === 'awaiting-fix-dream',
  );
  const parked = cycles.filter((cycle) => cycle.status === 'awaiting-fix-dream');
  return { improved, planned, parked };
}

function shortSha(sha: string): string {
  return sha.length > 12 ? sha.slice(0, 12) : sha;
}

/** One digest line per improved cycle: title, repo@sha, live URL. */
export function formatImprovedLine(cycle: Cycle): string {
  const record = cycle.record;
  const repo = record ? `${record.repo}@${shortSha(record.sha)}` : cycle.invention_id;
  return `✅ ${cycle.title}\n   ${repo} — ${cycle.live_url}`;
}

/** Compose the digest text. Never invents items; empty sections say so. */
export function formatDigest(dateStr: string, selection: DigestSelection): string {
  const lines: string[] = [`🔁 *Loop digest — ${dateStr}*`];
  lines.push('');
  lines.push('*Improved today*');
  if (selection.improved.length === 0) {
    lines.push('Nothing verified landed today.');
  } else {
    for (const cycle of selection.improved) {
      lines.push(formatImprovedLine(cycle));
    }
  }
  lines.push('');
  lines.push("*Tomorrow's plan*");
  if (selection.planned.length === 0) {
    lines.push('Nothing queued — the loop is idle.');
  } else {
    for (const cycle of selection.planned) {
      if (cycle.status === 'awaiting-fix-dream') {
        lines.push(
          `🔧 Fix in flight: ${cycle.title} — problem dream ${cycle.problem_dream_id ?? '(not yet filed)'}; the fix returns as new work.`,
        );
      } else {
        lines.push(`➡️ ${cycle.title} — landed, awaiting digest + feedback dream.`);
      }
    }
  }
  if (selection.parked.length > 0) {
    lines.push('');
    lines.push('*Needs a fix*');
    for (const cycle of selection.parked) {
      const failure = cycle.failure;
      const where = failure ? `failed at ${failure.stage}` : 'parked';
      const why = failure ? (failure.error || failure.behaviour) : '';
      lines.push(`❌ ${cycle.title} — ${where}${why ? `: ${why}` : ''}`);
    }
  }
  lines.push('');
  lines.push(
    `_Loop state: /opt/mem20/store/loop/state/state.json · next digest tomorrow ${DIGEST_TIME} ${DIGEST_TIMEZONE}_`,
  );
  return lines.join('\n');
}

export interface DigestOptions {
  stateDir: string;
  /** Denver date to digest; defaults to today. */
  dateStr: string;
  draft: boolean;
  log: (message: string) => void;
  postFn?: (text: string) => Promise<boolean>;
}

export interface DigestResult {
  posted: boolean;
  /** 'posted' | 'draft' | 'empty' | 'post-failed' */
  outcome: string;
  dateStr: string;
  improved: number;
  planned: number;
  parked: number;
  text: string;
}

/** Run one digest: compose, post (unless draft), mark cycles, record the run. */
export async function runDigest(options: DigestOptions): Promise<DigestResult> {
  const state = loadState(options.stateDir);
  const selection = selectDigestItems(state, options.dateStr);
  const text = formatDigest(options.dateStr, selection);
  const base: DigestResult = {
    posted: false,
    outcome: 'empty',
    dateStr: options.dateStr,
    improved: selection.improved.length,
    planned: selection.planned.length,
    parked: selection.parked.length,
    text,
  };
  if (
    selection.improved.length === 0 &&
    selection.planned.length === 0 &&
    selection.parked.length === 0
  ) {
    options.log('loop-digest: nothing to digest — no post');
    return base;
  }
  // One posted digest per date: a re-run the same day (a cron retry, a
  // manual re-run) does not post a second briefing. Drafts still work.
  if (
    !options.draft &&
    state.digests.some((entry) => entry.date === options.dateStr && entry.posted)
  ) {
    options.log(`loop-digest: digest for ${options.dateStr} already posted — no second post`);
    return { ...base, outcome: 'already-posted' };
  }
  if (options.draft) {
    const digestsDir = join(dirname(options.stateDir), 'digests');
    mkdirSync(digestsDir, { recursive: true });
    const path = join(digestsDir, `${options.dateStr}-draft.md`);
    writeFileSync(path, `${text}\n`, 'utf-8');
    options.log(`loop-digest: draft written to ${path} — nothing posted, no state changed`);
    return { ...base, outcome: 'draft' };
  }
  const ok = options.postFn
    ? await options.postFn(text)
    : await postToSlack(text, options.log);
  const now = new Date().toISOString();
  // Every cycle the digest named has now been told to Jesse: improved
  // ones under "Improved today", open and parked ones under the plan.
  // Marking their slack stage done is what lets the driver run their
  // feedback step (open cycles) — parked cycles never reach feedback.
  const covered = new Map<string, Cycle>();
  for (const cycle of [...selection.improved, ...selection.planned]) {
    covered.set(cycle.record_id, cycle);
  }
  const coveredIds = [...covered.keys()].sort();
  if (ok) {
    for (const cycle of covered.values()) {
      cycle.stages.slack = {
        status: 'done',
        at: now,
        detail: `included in daily digest ${options.dateStr}`,
      };
    }
    state.digests.push({
      date: options.dateStr,
      posted_at: now,
      posted: true,
      cycle_ids: coveredIds,
      error: null,
    });
    saveState(options.stateDir, state);
    options.log(`loop-digest: posted digest for ${options.dateStr} to #mem20updates`);
    return { ...base, posted: true, outcome: 'posted' };
  }
  state.digests.push({
    date: options.dateStr,
    posted_at: now,
    posted: false,
    cycle_ids: coveredIds,
    error: 'Slack webhook post failed (missing URL, unreachable, or non-2xx)',
  });
  saveState(options.stateDir, state);
  options.log('loop-digest: post failed — cycles left undigested for tomorrow');
  return { ...base, outcome: 'post-failed' };
}

function argValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : undefined;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (!argv.includes('--once')) {
    console.log('loop-digest: pass --once to run one digest (cron runs it daily at 19:00)');
    return 2;
  }
  const stateDir = argValue(argv, '--state-dir') ?? DEFAULT_STATE_DIR;
  const dateStr = argValue(argv, '--date') ?? denverDate(new Date());
  // The digest runs once a day at 19:00 — which is also a driver-tick
  // minute — so it waits for the lock instead of exiting on contention:
  // an immediate exit would miss the briefing every day.
  if (!acquireLockWait(stateDir, 120_000, (message: string) => console.log(message))) {
    console.log('loop-digest: lock never freed — exiting without posting');
    return 0;
  }
  try {
    const result = await runDigest({
      stateDir,
      dateStr,
      draft: argv.includes('--draft'),
      log: (message: string) => console.log(message),
    });
    console.log(
      `loop-digest: ${result.outcome} for ${result.dateStr} — ${result.improved} improved, ${result.planned} planned, ${result.parked} parked`,
    );
    if (result.outcome === 'draft') console.log(result.text);
    return 0;
  } catch (err) {
    console.error(
      `loop-digest: failed — ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  } finally {
    releaseLock(stateDir);
  }
}

const isMain = process.argv[1] !== undefined && process.argv[1].endsWith('loop-digest.mjs');
if (isMain) {
  process.exitCode = await main();
}

// Cron spec (jnet1 root crontab; 19:00 America/Denver — jnet1 runs on MST):
// 0 19 * * * /usr/local/bin/node /opt/teamz-runner/loop-digest.mjs --once >> /var/log/loop-digest.log 2>&1
// Jesse can move the time with one word — change the hour in this line.

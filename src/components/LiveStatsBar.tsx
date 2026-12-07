/**
 * LiveStatsBar - the fleet's actual numbers, read from the runner.
 *
 * This is the answer to "show the actual live stats from the runner". Every
 * figure is counted from `GET /runner-state` (and `GET /usage` for today's
 * tokens) by `lib/liveStats`; nothing here is a constant, a seed or a guess.
 *
 * Three honest states, never a fourth:
 *  - no snapshot yet  -> "reading the runner…" (not zeros)
 *  - snapshot, stale  -> the numbers, labelled with their age
 *  - snapshot, live   -> the numbers
 *
 * A figure whose source did not answer (today's tokens when `/usage` is not
 * proxied) renders as "—" with a title saying why, never as 0.
 */

import type { LiveStats } from '../lib/liveStats';
import { formatRelative } from '../lib/format';

interface Props {
  stats: LiveStats | null;
  /** True when the last poll failed and `stats` is the last good read. */
  stale: boolean;
  /** The workspace's own connection state, so the bar cannot overclaim. */
  status?: 'connecting' | 'live' | 'offline';
  /** Opens the Jobs & Scheduler panel. */
  onOpenJobs?: () => void;
  /** Opens the Usage & health panel. */
  onOpenUsage?: () => void;
}

const n = (v: number): string => v.toLocaleString();

function Stat({
  value,
  label,
  tone,
  title,
  onClick,
}: {
  value: string;
  label: string;
  tone?: 'ok' | 'warn' | 'bad' | 'mute';
  title?: string;
  onClick?: () => void;
}) {
  const body = (
    <>
      <b className={tone ? `is-${tone}` : undefined}>{value}</b>
      <span>{label}</span>
    </>
  );
  return onClick ? (
    <button type="button" className="live-stat is-link" title={title} onClick={onClick}>
      {body}
    </button>
  ) : (
    <div className="live-stat" title={title}>
      {body}
    </div>
  );
}

export function LiveStatsBar({ stats, stale, status, onOpenJobs, onOpenUsage }: Props) {
  if (!stats) {
    return (
      <div className="live-stats is-empty" role="status">
        <span className="live-stats-lead">
          {status === 'offline'
            ? 'Runner unreachable — no live stats to show.'
            : 'Reading the runner…'}
        </span>
        {status === 'offline' && (
          <span className="live-stats-note">
            Nothing here is staged data. The numbers appear once the runner answers.
          </span>
        )}
      </div>
    );
  }

  const { agents, jobs, runs, cron, approvals, usage } = stats;
  const age = formatRelative(stats.fetchedAt);
  const lastRun = stats.lastRunAt !== null ? formatRelative(stats.lastRunAt) : null;

  return (
    <div className={`live-stats${stale ? ' is-stale' : ''}`} role="status" aria-label="Live runner stats">
      <Stat
        value={`${n(agents.working)}/${n(agents.total)}`}
        label="agents working"
        tone={agents.working > 0 ? 'ok' : 'mute'}
        title={`${agents.working} agent${agents.working === 1 ? '' : 's'} with a dispatch open right now, out of ${agents.total} in the runner's roster.`}
      />
      <Stat
        value={n(agents.active24h)}
        label="active 24h"
        tone={agents.active24h > 0 ? 'ok' : 'mute'}
        title={`${agents.active24h} agent${agents.active24h === 1 ? '' : 's'} ran at least once in the last 24 hours. ${agents.idle} have not.`}
      />
      <Stat
        value={`${n(jobs.active)}/${n(jobs.total)}`}
        label="jobs active"
        tone={jobs.paused > 0 ? 'warn' : 'ok'}
        title={`${jobs.active} active, ${jobs.paused} paused, ${jobs.total} total jobs in the runner's state.`}
        onClick={onOpenJobs}
      />
      <Stat
        value={n(runs.inFlight)}
        label="in flight"
        tone={runs.inFlight > 0 ? 'ok' : 'mute'}
        title={`${runs.inFlight} dispatch${runs.inFlight === 1 ? '' : 'es'} open and inside the 10-minute deadline.`}
      />
      <Stat
        value={n(runs.ok)}
        label="runs ok"
        tone="ok"
        title={`${runs.ok} successful runs out of ${runs.onRecord} the runner still holds.`}
      />
      <Stat
        value={n(runs.failed)}
        label="runs failed"
        tone={runs.failed > 0 ? 'bad' : 'mute'}
        title={`${runs.failed} failed or blocked runs out of ${runs.onRecord} on record.`}
      />
      <Stat
        value={`${n(cron.enabled)}/${n(cron.total)}`}
        label="cron on"
        tone={cron.enabled > 0 ? 'ok' : 'mute'}
        title={`${cron.enabled} of ${cron.total} cron schedules enabled.`}
        onClick={onOpenJobs}
      />
      <Stat
        value={n(approvals.pending)}
        label="approvals"
        tone={approvals.pending > 0 ? 'warn' : 'mute'}
        title={
          approvals.pending > 0
            ? `${approvals.pending} approval${approvals.pending === 1 ? '' : 's'} waiting for a decision.`
            : `No approvals waiting (${approvals.total} decided on record).`
        }
        onClick={onOpenJobs}
      />
      <Stat
        value={usage ? n(usage.totalTokens) : '—'}
        label={usage ? `tokens ${usage.date.slice(5)}` : 'tokens today'}
        tone={usage ? undefined : 'mute'}
        title={
          usage
            ? `${n(usage.calls)} calls and ${n(usage.totalTokens)} tokens today (${usage.date}, UTC), as the runner's /usage reports.`
            : 'The runner did not answer /usage, so today\'s token count is unknown — not zero.'
        }
        onClick={onOpenUsage}
      />
      <span className="live-stats-age" title={`Snapshot read ${new Date(stats.fetchedAt).toLocaleString()}`}>
        {stale ? 'stale · ' : ''}
        {lastRun ? `last run ${lastRun} · ` : 'no runs on record · '}
        read {age}
      </span>
    </div>
  );
}

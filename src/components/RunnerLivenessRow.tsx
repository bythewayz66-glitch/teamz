import { useEffect, useState } from 'react';
import {
  buildRunnerLiveness,
  payloadToLines,
  type RunnerLivenessPayload,
} from '../lib/runnerLiveness';

/**
 * Runner liveness — the one row that answers "is the runner running right
 * now?", read from `runner_gone` / `runner_back` in the runner's event log.
 *
 * Three honest outcomes, never a fourth:
 *  - `gone`    — an unanswered `runner_gone`; shows the reason and downtime.
 *  - `running` — a `runner_back` or a `boot` with no open outage.
 *  - `unknown` — no liveness events, or the log could not be read. Says
 *                "no data" and why; it never shows zero and never claims up.
 */
export function RunnerLivenessRow({ now }: { now: number }) {
  const [liveness, setLiveness] = useState<RunnerLivenessPayload | null>(null);
  const [asked, setAsked] = useState(false);

  // The event log is a local file on the UI host, so this is its own
  // same-origin route, not part of /runner-state. Poll it on the same 60s
  // cadence as the rest of the panel.
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      fetch('/teamz/api/liveness', { headers: { Accept: 'application/json' } })
        .then((r) => (r.ok ? r.json() : null))
        .then((d) => {
          if (cancelled) return;
          setAsked(true);
          if (d && typeof d === 'object' && Array.isArray((d as RunnerLivenessPayload).events)) {
            setLiveness(d as RunnerLivenessPayload);
          }
        })
        .catch(() => {
          if (!cancelled) setAsked(true);
        });
    };
    load();
    const timer = setInterval(load, 60_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  if (!liveness) {
    return (
      <div className="meter-note" style={{ marginBottom: 10 }}>
        <strong>Runner liveness:</strong> no data —{' '}
        {asked
          ? 'the UI server did not answer /teamz/api/liveness (this build may be served without that route).'
          : 'asking the UI server for the runner event log…'}{' '}
        That is not the same as the runner being up.
      </div>
    );
  }
  if (!liveness.ok) {
    return (
      <div className="meter-note" style={{ marginBottom: 10 }}>
        <strong>Runner liveness:</strong> no data — the event log could not be read
        {liveness.path ? ` (${liveness.path})` : ''}
        {liveness.error ? `: ${liveness.error}` : ''}. Not the same as zero outages.
      </div>
    );
  }
  const v = buildRunnerLiveness(payloadToLines(liveness), now);
  const chip = v.state === 'gone' ? 'is-starved' : v.state === 'running' ? 'is-active' : 'is-sleeping';
  const label = v.state === 'gone' ? 'Runner down' : v.state === 'running' ? 'Runner up' : 'No data';
  return (
    <div className="meter-note" style={{ marginBottom: 10 }}>
      <strong>Runner liveness:</strong>{' '}
      <span className={`status-chip ${chip}`}>{label}</span> {v.line}
      {v.goneCount > 0 && (
        <span className="lib-muted">
          {' '}
          · {v.goneCount} outage{v.goneCount === 1 ? '' : 's'} and {v.backCount} recovery
          {v.backCount === 1 ? '' : 'ies'} in the log tail
        </span>
      )}
    </div>
  );
}

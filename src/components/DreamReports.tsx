/**
 * DreamReports \u2014 the Dream reports, read from the live runner.
 *
 * A Dream is a scheduled self-review: an enrolled agent re-reads its own
 * recent work and replies with one strict JSON report (`changed`, `summary`,
 * `findings[]`, `proposals[]`). The runner records each run in its own state
 * as a `cron-dream-*` cron job, and `GET /teamz/api/dreams` exposes those
 * jobs and their runs read-only.
 *
 * This panel shows them in the Build Room, where the work they review
 * happened. It parses the run's `detail` as a report when it is one, and
 * otherwise shows the excerpt as the runner recorded it \u2014 a failed run is
 * shown as failed, never hidden and never dressed up as a report.
 *
 * Read-only: a Dream never edits an agent, and nothing here writes.
 */

import { useEffect, useState } from 'react';
import { fetchDreams, dreamsUrl } from '../api/runnerState';
import type { RunnerDream, RunnerDreamRun } from '../api/runnerState';
import { formatRelative } from '../lib/format';

/** The report body a Dream run's `detail` carries when it parsed. */
interface DreamReportBody {
  changed: boolean;
  summary: string;
  findings: string[];
  proposals: Array<{ target: string; change: string; why: string }>;
}

/**
 * Parse a run's detail as a Dream report. The runner keeps a 200-character
 * excerpt, so a long report is usually truncated and will not parse \u2014 that
 * is expected, and the excerpt is shown instead. Returns null when the text
 * is not a complete report object.
 */
export function parseDreamDetail(detail: string): DreamReportBody | null {
  const text = (detail ?? '').trim();
  if (!text) return null;
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.changed !== 'boolean' || typeof r.summary !== 'string' || !r.summary.trim()) {
    return null;
  }
  const findings = Array.isArray(r.findings)
    ? r.findings.filter((f): f is string => typeof f === 'string' && f.trim() !== '')
    : [];
  const proposals = Array.isArray(r.proposals)
    ? r.proposals
        .filter((p): p is Record<string, unknown> => p !== null && typeof p === 'object')
        .map((p) => ({
          target: typeof p.target === 'string' ? p.target : 'other',
          change: typeof p.change === 'string' ? p.change : '',
          why: typeof p.why === 'string' ? p.why : '',
        }))
        .filter((p) => p.change !== '')
    : [];
  return { changed: r.changed, summary: r.summary.trim(), findings, proposals };
}

function RunRow({ run }: { run: RunnerDreamRun }) {
  const report = run.ok ? parseDreamDetail(run.detail) : null;
  return (
    <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--border, #242f40)' }}>
      <p className="muted" style={{ margin: 0 }}>
        <span className="mono">{formatRelative(run.ts)}</span>
        {' \u00b7 '}
        {run.ok ? 'ran' : 'failed'}
        {report ? (report.changed ? ' \u00b7 proposed changes' : ' \u00b7 nothing to change') : ''}
      </p>
      {report ? (
        <>
          <p style={{ margin: '4px 0 0' }}>{report.summary}</p>
          {report.findings.length > 0 && (
            <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
              {report.findings.map((f, i) => (
                <li key={i} className="muted">
                  {f}
                </li>
              ))}
            </ul>
          )}
          {report.proposals.length > 0 && (
            <ul style={{ margin: '4px 0 0 18px', padding: 0 }}>
              {report.proposals.map((p, i) => (
                <li key={i}>
                  <strong>{p.target}</strong>: {p.change}
                  {p.why && <span className="muted"> \u2014 {p.why}</span>}
                </li>
              ))}
            </ul>
          )}
        </>
      ) : (
        <p className="muted" style={{ margin: '4px 0 0' }}>
          {run.detail
            ? run.detail
            : run.ok
              ? 'The runner recorded no reply excerpt for this run.'
              : 'The runner recorded a failure with no detail.'}
        </p>
      )}
    </div>
  );
}

export function DreamReports() {
  const [dreams, setDreams] = useState<RunnerDream[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [openJobId, setOpenJobId] = useState<string | null>(null);

  const load = () => {
    setLoading(true);
    setError(null);
    fetchDreams()
      .then((d) => {
        if (d === null) {
          setError('The Dream endpoint is not answering.');
          setDreams(null);
        } else {
          setDreams(d);
        }
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Could not load Dreams.'))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const totalRuns = (dreams ?? []).reduce((n, d) => n + d.runs.length, 0);

  return (
    <div className="info-block" style={{ margin: '0 0 12px' }}>
      <h3>Dream reports</h3>
      <p className="muted" style={{ marginTop: 0 }}>
        Scheduled self-reviews from the live runner. A Dream proposes changes; it never edits an
        agent. Read-only.
      </p>
      {loading && dreams === null && <p className="muted">Loading Dreams\u2026</p>}
      {error && (
        <div>
          <p className="field-error">{error}</p>
          <p className="muted">
            Endpoint: <code>{dreamsUrl()}</code>
          </p>
          <button className="btn ghost sm" onClick={load}>
            Retry
          </button>
        </div>
      )}
      {dreams !== null && dreams.length === 0 && (
        <p className="muted">
          No Dream is scheduled on the runner. Dream is opt-in per agent; see docs/DREAM.md.
        </p>
      )}
      {dreams !== null && dreams.length > 0 && (
        <>
          <p className="muted">
            {dreams.length} Dream schedule{dreams.length === 1 ? '' : 's'} \u00b7 {totalRuns} recorded run
            {totalRuns === 1 ? '' : 's'} \u00b7{' '}
            <button className="btn ghost sm" onClick={load} disabled={loading}>
              Refresh
            </button>
          </p>
          {dreams.map((d) => {
            const open = openJobId === d.jobId;
            const latest = d.runs[0];
            return (
              <div key={d.jobId} style={{ marginTop: 10 }}>
                <p style={{ margin: 0 }}>
                  <button
                    className="btn ghost sm"
                    onClick={() => setOpenJobId(open ? null : d.jobId)}
                    aria-expanded={open}
                  >
                    {open ? '\u25be' : '\u25b8'} {d.name}
                  </button>{' '}
                  <span className="muted">
                    \u00b7 {d.enabled ? 'enabled' : 'disabled'}
                    {d.schedule ? ` \u00b7 ${d.schedule}` : ''}
                    {latest ? ` \u00b7 last ${formatRelative(latest.ts)}` : ' \u00b7 never run'}
                  </span>
                </p>
                {open && (
                  <div style={{ marginLeft: 12 }}>
                    {d.runs.length === 0 && (
                      <p className="muted">No run recorded yet for this schedule.</p>
                    )}
                    {d.runs.map((run) => (
                      <RunRow key={`${d.jobId}-${run.ts}`} run={run} />
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </>
      )}
    </div>
  );
}

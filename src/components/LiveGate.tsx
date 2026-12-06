/**
 * LiveGate — what the app shows before (or instead of) live runner data.
 *
 * The old build never had this state: it always had a demo cast to render, so
 * an unreachable runner looked like a working app with the wrong agents. Now
 * an empty workspace is a real state with a real explanation:
 *
 *   connecting — the first poll has not answered yet
 *   offline    — the last poll failed; says why, and offers a retry
 *
 * Nothing here invents data. If the runner is down, the screen says so.
 */

import type { LiveStatus } from '../store/useWorkspace';
import { runnerStateUrl } from '../api/runnerState';

interface Props {
  live: LiveStatus;
  onRetry: () => void;
}

export function LiveGate({ live, onRetry }: Props) {
  if (live.status === 'live') return null;

  const connecting = live.status === 'connecting';

  return (
    <main className="chat-pane empty-pane">
      <div className="empty-card live-gate">
        <div className="empty-glyph" aria-hidden="true">
          {connecting ? '🛰️' : '⚠️'}
        </div>
        <h2>{connecting ? 'Connecting to the live runner…' : 'The live runner is unreachable'}</h2>
        {connecting ? (
          <p>
            Reading the 24/7 runner&apos;s state. The workspace is built from that state — no demo
            agents, no sample messages.
          </p>
        ) : (
          <>
            <p>
              The UI could not read the runner, so it is showing nothing rather than staged data.
              {live.error ? (
                <>
                  {' '}
                  <span className="mono">({live.error})</span>
                </>
              ) : null}
            </p>
            <p className="muted">
              Endpoint: <code>{runnerStateUrl()}</code>
            </p>
            <button className="btn primary sm" onClick={onRetry}>
              Retry now
            </button>
          </>
        )}
      </div>
    </main>
  );
}

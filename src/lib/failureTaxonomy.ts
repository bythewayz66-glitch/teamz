/**
 * Failure taxonomy — turns a failed run into a stable code and a route.
 *
 * `lib/jobs.ts` carries exactly two machine-readable failure reasons
 * (`dispatch-timeout`, `orphaned`), both from lifecycle rules. Everything else
 * a run can do wrong — an empty reply, a gate refusal, a missing staged patch,
 * a blocked approval — is only prose in `blockedReason` or the output, so the
 * decision "retry it, or send it to Dreamz?" is made by reading English.
 *
 * Teamily.md states that decision as a rule, not a suggestion: a missing-patch
 * failure gets ONE send-back to implement, and if it still stages no patch it
 * goes all the way back to Dreamz — "no second retry, no loop." A rule that
 * lives only in prose is a rule the runner cannot enforce.
 *
 * This module is the enforcement point: a pure classifier that maps the
 * evidence a failed run leaves behind to a code, whether it is retryable, and
 * where it must go next. It never retries anything itself.
 */

import type { JobStage, StageRunFailureReason } from './jobs';

/** Every failure code the fleet can act on. */
export type FailureCode =
  | 'dispatch-timeout'
  | 'orphaned'
  | 'no-staged-patch'
  | 'empty-output'
  | 'gate-refused'
  | 'approval-blocked'
  | 'agent-error';

/** Where a failed run must go next. */
export type FailureRoute = 'retry' | 'dreamz' | 'reviewer' | 'none';

export interface FailureVerdict {
  code: FailureCode;
  /** May the same stage be dispatched again as-is? */
  retryable: boolean;
  route: FailureRoute;
  /** One line for the job history and the UI. */
  reason: string;
}

/** The evidence a failed run leaves behind. Every field is optional. */
export interface FailureEvidence {
  stage: JobStage;
  /** The lifecycle reason, when the failure came from a rule rather than the agent. */
  failureReason?: StageRunFailureReason;
  /** The run's recorded output, if any. */
  output?: string | null;
  /** Why the stage was blocked, when it never ran. */
  blockedReason?: string | null;
  /** True when a staged patch exists for this job (implement/upgrade only). */
  hasStagedPatch?: boolean;
  /** How many times this stage has already been sent back to implement. */
  priorSendBacks?: number;
}

/** A reply that is only whitespace, or only a refusal marker, is not work. */
function isSubstantive(output: string | null | undefined): boolean {
  if (!output) return false;
  const t = output.trim();
  if (t.length === 0) return false;
  if (/^(no[- ]?change|n\/a|none|nothing to do)\.?$/i.test(t)) return false;
  return true;
}

/**
 * Classify a failed run.
 *
 * Order matters: a lifecycle reason outranks everything (it is the most
 * specific evidence), then a blocked stage, then the stage's own deliverable
 * rule, then the generic empty-reply case. The implement/upgrade rule is the
 * one Teamily.md spells out: no staged patch means the stage FAILED, and the
 * second such failure goes to Dreamz rather than looping.
 */
export function classifyFailure(e: FailureEvidence): FailureVerdict {
  if (e.failureReason === 'dispatch-timeout') {
    return {
      code: 'dispatch-timeout',
      retryable: true,
      route: 'retry',
      reason: 'the run blew its dispatch deadline — the agent never answered; retry the stage',
    };
  }
  if (e.failureReason === 'orphaned') {
    return {
      code: 'orphaned',
      retryable: true,
      route: 'retry',
      reason: 'the runner died mid-run and the run was reaped; retry the stage',
    };
  }
  if (e.blockedReason) {
    const blocked = e.blockedReason.toLowerCase();
    if (blocked.includes('approval')) {
      return {
        code: 'approval-blocked',
        retryable: false,
        route: 'reviewer',
        reason: 'the stage is gated and has no live approval — it needs the Reviewer, not a retry',
      };
    }
    return {
      code: 'gate-refused',
      retryable: false,
      route: 'dreamz',
      reason: `the stage was refused before it ran: ${e.blockedReason}`,
    };
  }
  const needsPatch = e.stage === 'implement' || e.stage === 'upgrade';
  if (needsPatch && e.hasStagedPatch === false) {
    const prior = e.priorSendBacks ?? 0;
    if (prior >= 1) {
      return {
        code: 'no-staged-patch',
        retryable: false,
        route: 'dreamz',
        reason: 'no staged patch after one send-back — per the no-second-retry rule this goes to Dreamz',
      };
    }
    return {
      code: 'no-staged-patch',
      retryable: true,
      route: 'retry',
      reason: 'no staged patch — one send-back to implement, with the reason telling the agent to stage one',
    };
  }
  if (!isSubstantive(e.output)) {
    return {
      code: 'empty-output',
      retryable: true,
      route: 'retry',
      reason: 'the run produced no substantive output — retry the stage once',
    };
  }
  return {
    code: 'agent-error',
    retryable: false,
    route: 'dreamz',
    reason: 'the agent produced output but the stage still failed — send the evidence to Dreamz as a problem dream',
  };
}

/** True when the verdict says the same stage may be dispatched again unchanged. */
export function shouldRetry(v: FailureVerdict): boolean {
  return v.retryable && v.route === 'retry';
}

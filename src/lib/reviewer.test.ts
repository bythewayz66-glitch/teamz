import { describe, expect, it } from 'vitest';
import {
  decideApproval,
  decideApprovalByDecider,
  decideApprovalByReviewer,
  isHighStakes,
  requestApproval,
  stageRequiresApproval,
} from './governance';

describe('isHighStakes — extra Reviewer scrutiny, never a different approver', () => {
  it('release, advertise, and sell are always high-stakes', () => {
    expect(isHighStakes('release')).toBe(true);
    expect(isHighStakes('advertise')).toBe(true);
    expect(isHighStakes('sell')).toBe(true);
  });

  it('spending, publishing, and destructive flags are high-stakes on any stage', () => {
    expect(isHighStakes('document', { spendsMoney: true })).toBe(true);
    expect(isHighStakes('document', { publishesPublic: true })).toBe(true);
    expect(isHighStakes('implement', { destructive: true })).toBe(true);
    expect(isHighStakes('build', { spendsMoney: true })).toBe(true);
  });

  it('a routine stage that only requires review is NOT high-stakes', () => {
    expect(isHighStakes('build', { requiresReview: true })).toBe(false);
    expect(isHighStakes('design')).toBe(false);
    expect(isHighStakes('implement')).toBe(false);
    expect(isHighStakes('document')).toBe(false);
  });
});

describe('stageRequiresApproval — the review marker gates without changing the approver', () => {
  it('requiresReview gates a routine stage', () => {
    expect(stageRequiresApproval('build', { requiresReview: true })).toBe(true);
    expect(stageRequiresApproval('build')).toBe(false);
  });

  it('a high-stakes flag gates even when it is not a gated stage', () => {
    expect(stageRequiresApproval('implement', { destructive: true })).toBe(true);
  });
});

describe('decideApprovalByReviewer — the record says who decided', () => {
  it('marks the approval decided by the Reviewer, with the reason attached', () => {
    const req = requestApproval('job-1', 'Job', 'build', 'needs a decision', 1000);
    const decided = decideApprovalByReviewer(req, 'approved', 'routine code change', 2000);
    expect(decided.status).toBe('approved');
    expect(decided.decidedBy).toBe('reviewer');
    expect(decided.decidedAt).toBe(2000);
    expect(decided.reason).toContain('routine code change');
  });

  it('a Reviewer denial is recorded, never silently dropped', () => {
    const req = requestApproval('job-1', 'Job', 'build', 'needs a decision', 1000);
    const decided = decideApprovalByReviewer(req, 'denied', 'too risky', 2000);
    expect(decided.status).toBe('denied');
    expect(decided.decidedBy).toBe('reviewer');
  });

  it('a decided request cannot be decided again', () => {
    const req = requestApproval('job-1', 'Job', 'build', 'needs a decision', 1000);
    const decided = decideApprovalByReviewer(req, 'approved', 'ok', 2000);
    expect(() => decideApprovalByReviewer(decided, 'approved', 'again', 3000)).toThrow();
  });

  it('every decision is the Reviewer’s — decideApproval records the Reviewer too, including for high-stakes stages', () => {
    const req = requestApproval('job-1', 'Job', 'release', 'needs a decision', 1000);
    const decided = decideApproval(req, 'approved', 2000);
    expect(decided.decidedBy).toBe('reviewer');
  });
});

describe('decideApprovalByDecider — mechanical gate and Jesse bypass are recorded as themselves (LLM-to-runtime rewrite, Dec 3 2026)', () => {
  it('a mechanical-gate denial is recorded with decidedBy mechanical-gate', () => {
    const req = requestApproval('job-1', 'Job', 'upgrade', 'needs a decision', 1000);
    const decided = decideApprovalByDecider(req, 'denied', 'no patch file for job-1', 'mechanical-gate', 2000);
    expect(decided.status).toBe('denied');
    expect(decided.decidedBy).toBe('mechanical-gate');
    expect(decided.decidedAt).toBe(2000);
    expect(decided.reason).toContain('Mechanical gate denied: no patch file for job-1');
  });

  it('a Jesse-bypass approval is recorded with decidedBy jesse-bypass', () => {
    const req = requestApproval('job-1', 'Job', 'upgrade', 'needs a decision', 1000, 'jesse');
    expect(req.initiatedBy).toBe('jesse');
    const decided = decideApprovalByDecider(
      req,
      'approved',
      'Jesse-initiated — judgment bypassed (mechanical checks passed)',
      'jesse-bypass',
      2000,
    );
    expect(decided.status).toBe('approved');
    expect(decided.decidedBy).toBe('jesse-bypass');
    expect(decided.reason).toContain('Jesse bypass approved:');
  });

  it('a reviewer decision through the decider keeps the exact old format', () => {
    const req = requestApproval('job-1', 'Job', 'build', 'needs a decision', 1000);
    const decided = decideApprovalByDecider(req, 'approved', 'routine code change', 'reviewer', 2000);
    expect(decided.decidedBy).toBe('reviewer');
    expect(decided.reason).toContain('Reviewer approved: routine code change');
    // And the old wrapper agrees with it.
    const viaWrapper = decideApprovalByReviewer(
      requestApproval('job-1', 'Job', 'build', 'needs a decision', 1000),
      'approved',
      'routine code change',
      2000,
    );
    expect(viaWrapper.reason).toBe(decided.reason);
  });

  it('a decided request cannot be decided again, whoever the decider is', () => {
    const req = requestApproval('job-1', 'Job', 'upgrade', 'needs a decision', 1000);
    const decided = decideApprovalByDecider(req, 'denied', 'no patch file', 'mechanical-gate', 2000);
    expect(() => decideApprovalByDecider(decided, 'approved', 'again', 'reviewer', 3000)).toThrow();
  });
});

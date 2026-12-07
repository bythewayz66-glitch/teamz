/**
 * The budget dispatch gate.
 *
 * Pins the rule that an approved limit actually blocks, that a proposal never
 * does, and that a dollar budget with no cost rate is `unknown` — never zero,
 * never silently "fine".
 */
import { describe, expect, it } from 'vitest';
import { agentPeriodUsage, gateDispatch, type BudgetLimit } from './budgetGate';
import type { CostRate, UsageBucket, UsageLedger } from './usageLedger';

const NOW = Date.UTC(2026, 11, 6, 12, 0, 0);
const DAY = 86_400_000;

const bucket = (calls: number, promptTokens = 0, completionTokens = 0): UsageBucket => ({
  calls,
  promptTokens,
  completionTokens,
  totalTokens: promptTokens + completionTokens,
});

function ledger(days: Record<string, Record<string, UsageBucket>>): UsageLedger {
  return { days, since: Object.keys(days).sort()[0] ?? null };
}

const today = new Date(NOW).toISOString().slice(0, 10);
const yesterday = new Date(NOW - DAY).toISOString().slice(0, 10);

const budget = (over: Partial<BudgetLimit> = {}): BudgetLimit => ({
  id: 'budget-1',
  scope: { kind: 'agent', agentId: 'agent-a' },
  period: 'day',
  unit: 'calls',
  limit: 10,
  status: 'approved',
  ...over,
});

const RATE: CostRate = { inputPerMillion: 1, outputPerMillion: 2 };

describe('gateDispatch', () => {
  it('allows when no approved budget applies', () => {
    const r = gateDispatch({ agentId: 'agent-a', budgets: [], ledger: ledger({}), rate: null, nowMs: NOW });
    expect(r.allowed).toBe(true);
    expect(r.state).toBe('no-limit');
    expect(r.budgetId).toBeNull();
  });

  it('never binds on a proposed budget', () => {
    const r = gateDispatch({
      agentId: 'agent-a',
      budgets: [budget({ status: 'proposed', limit: 1 })],
      ledger: ledger({ [today]: { 'agent-a': bucket(50) } }),
      rate: null,
      nowMs: NOW,
    });
    expect(r.allowed).toBe(true);
    expect(r.state).toBe('no-limit');
  });

  it('allows under the limit and reports the fraction', () => {
    const r = gateDispatch({
      agentId: 'agent-a',
      budgets: [budget({ limit: 10 })],
      ledger: ledger({ [today]: { 'agent-a': bucket(3) } }),
      rate: null,
      nowMs: NOW,
    });
    expect(r.allowed).toBe(true);
    expect(r.state).toBe('ok');
    expect(r.used).toBe(3);
    expect(r.fraction).toBeCloseTo(0.3);
  });

  it('flags near at 80% but still allows', () => {
    const r = gateDispatch({
      agentId: 'agent-a',
      budgets: [budget({ limit: 10 })],
      ledger: ledger({ [today]: { 'agent-a': bucket(8) } }),
      rate: null,
      nowMs: NOW,
    });
    expect(r.allowed).toBe(true);
    expect(r.state).toBe('near');
  });

  it('refuses at or over the limit', () => {
    const r = gateDispatch({
      agentId: 'agent-a',
      budgets: [budget({ limit: 10 })],
      ledger: ledger({ [today]: { 'agent-a': bucket(10) } }),
      rate: null,
      nowMs: NOW,
    });
    expect(r.allowed).toBe(false);
    expect(r.state).toBe('over');
    expect(r.reason).toContain('dispatch refused');
  });

  it('counts a week budget across the last seven days only', () => {
    const r = gateDispatch({
      agentId: 'agent-a',
      budgets: [budget({ period: 'week', limit: 10 })],
      ledger: ledger({
        [today]: { 'agent-a': bucket(4) },
        [yesterday]: { 'agent-a': bucket(4) },
        [new Date(NOW - 30 * DAY).toISOString().slice(0, 10)]: { 'agent-a': bucket(100) },
      }),
      rate: null,
      nowMs: NOW,
    });
    expect(r.used).toBe(8);
    expect(r.state).toBe('near');
  });

  it('a fleet budget counts every agent', () => {
    const r = gateDispatch({
      agentId: 'agent-a',
      budgets: [budget({ scope: { kind: 'fleet' }, limit: 10 })],
      ledger: ledger({ [today]: { 'agent-a': bucket(6), 'agent-b': bucket(6) } }),
      rate: null,
      nowMs: NOW,
    });
    expect(r.used).toBe(12);
    expect(r.allowed).toBe(false);
  });

  it('a dollar budget with no cost rate is unknown, not zero, and does not block', () => {
    const r = gateDispatch({
      agentId: 'agent-a',
      budgets: [budget({ unit: 'dollars', limit: 5 })],
      ledger: ledger({ [today]: { 'agent-a': bucket(1, 1_000_000, 0) } }),
      rate: null,
      nowMs: NOW,
    });
    expect(r.state).toBe('unknown');
    expect(r.used).toBeNull();
    expect(r.allowed).toBe(true);
    expect(r.reason).toContain('no cost rate');
  });

  it('a dollar budget with a rate measures real spend', () => {
    const r = gateDispatch({
      agentId: 'agent-a',
      budgets: [budget({ unit: 'dollars', limit: 5 })],
      ledger: ledger({ [today]: { 'agent-a': bucket(1, 1_000_000, 1_000_000) } }),
      rate: RATE,
      nowMs: NOW,
    });
    expect(r.used).toBeCloseTo(3); // 1M in @ $1 + 1M out @ $2
    expect(r.state).toBe('ok');
  });

  it('the tightest applicable budget decides', () => {
    const r = gateDispatch({
      agentId: 'agent-a',
      budgets: [
        budget({ id: 'fleet', scope: { kind: 'fleet' }, limit: 100 }),
        budget({ id: 'tight', limit: 5 }),
      ],
      ledger: ledger({ [today]: { 'agent-a': bucket(6) } }),
      rate: null,
      nowMs: NOW,
    });
    expect(r.allowed).toBe(false);
    expect(r.budgetId).toBe('tight');
  });

  it('ignores a budget scoped to another agent', () => {
    const r = gateDispatch({
      agentId: 'agent-a',
      budgets: [budget({ scope: { kind: 'agent', agentId: 'agent-b' }, limit: 1 })],
      ledger: ledger({ [today]: { 'agent-a': bucket(50) } }),
      rate: null,
      nowMs: NOW,
    });
    expect(r.state).toBe('no-limit');
  });
});

describe('agentPeriodUsage', () => {
  it('sums one agent over the period', () => {
    const l = ledger({
      [today]: { 'agent-a': bucket(2, 10, 5), 'agent-b': bucket(9) },
      [yesterday]: { 'agent-a': bucket(3, 1, 1) },
    });
    const day = agentPeriodUsage(l, 'agent-a', 'day', NOW);
    expect(day.calls).toBe(2);
    const week = agentPeriodUsage(l, 'agent-a', 'week', NOW);
    expect(week.calls).toBe(5);
    expect(week.totalTokens).toBe(17);
  });
});

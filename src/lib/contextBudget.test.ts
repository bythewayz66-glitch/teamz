import { describe, expect, it } from 'vitest';
import { CONTEXT_BUDGET, fitContext, type ContextBlock } from './contextBudget';

const block = (stage: string, len: number, finishedAt: number): ContextBlock => ({
  stage,
  text: 'x'.repeat(len),
  finishedAt,
});

describe('fitContext', () => {
  it('keeps every block when they all fit', () => {
    const r = fitContext([block('design', 100, 1), block('build', 100, 2)]);
    expect(r.blocks).toHaveLength(2);
    expect(r.dropped).toEqual([]);
    expect(r.usedChars).toBe(200);
  });

  it('drops the oldest block first when the budget is short', () => {
    const r = fitContext([block('design', 100, 1), block('build', 100, 2), block('implement', 100, 3)], {
      maxChars: 250,
      perBlockChars: 150,
    });
    expect(r.dropped).toEqual(['design']);
    expect(r.blocks.map((b) => b.stage)).toEqual(['build', 'implement']);
  });

  it('always keeps the handoff, cut to the room left', () => {
    const r = fitContext([block('design', 500, 1)], { maxChars: 100, perBlockChars: 150 });
    expect(r.blocks).toHaveLength(1);
    expect(r.blocks[0].truncated).toBe(true);
    expect(r.blocks[0].text).toHaveLength(100);
  });

  it('drops a non-handoff block that does not fit whole rather than half-quoting it', () => {
    const r = fitContext([block('design', 400, 1), block('build', 100, 2)], { maxChars: 200, perBlockChars: 150 });
    expect(r.dropped).toEqual(['design']);
    expect(r.blocks.map((b) => b.stage)).toEqual(['build']);
  });

  it('returns blocks in lifecycle order', () => {
    const r = fitContext([block('design', 10, 1), block('build', 10, 2), block('implement', 10, 3)]);
    expect(r.blocks.map((b) => b.stage)).toEqual(['design', 'build', 'implement']);
  });

  it('says so when it dropped something', () => {
    const r = fitContext([block('design', 100, 1), block('build', 100, 2)], { maxChars: 120, perBlockChars: 150 });
    expect(r.reason).toContain('dropped');
  });

  it('handles an empty list', () => {
    const r = fitContext([]);
    expect(r.blocks).toEqual([]);
    expect(r.usedChars).toBe(0);
  });

  it('rejects a nonsense budget', () => {
    expect(() => fitContext([], { maxChars: 0 })).toThrow();
    expect(() => fitContext([], { perBlockChars: -1 })).toThrow();
  });

  it('exposes a sane default budget', () => {
    expect(CONTEXT_BUDGET.maxChars).toBeGreaterThan(CONTEXT_BUDGET.perBlockChars);
  });
});

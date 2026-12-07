import { describe, expect, it } from 'vitest';
import { guardStageSkip, NO_CHANGE_STAGES } from './stageSkipGuard';

describe('guardStageSkip', () => {
  it('refuses an empty output', () => {
    const v = guardStageSkip({ stage: 'design', output: '   ' });
    expect(v.advance).toBe(false);
    expect(v.skipped).toBe(true);
  });

  it('refuses NO-CHANGE on a stage that must produce something', () => {
    const v = guardStageSkip({ stage: 'design', output: 'NO-CHANGE' });
    expect(v.advance).toBe(false);
    expect(v.reason).toContain('only implement');
  });

  it('allows NO-CHANGE on the implement stage', () => {
    const v = guardStageSkip({ stage: 'implement', output: 'NO-CHANGE' });
    expect(v.advance).toBe(true);
    expect(v.skipped).toBe(false);
  });

  it('accepts the "no changes needed" spelling on implement', () => {
    expect(guardStageSkip({ stage: 'implement', output: 'No changes needed.' }).advance).toBe(true);
  });

  it('refuses a one-line reply on a stage that needs a deliverable', () => {
    const v = guardStageSkip({ stage: 'document', output: 'done' });
    expect(v.advance).toBe(false);
    expect(v.reason).toContain('at least 2');
  });

  it('accepts a substantive reply', () => {
    const v = guardStageSkip({ stage: 'document', output: '# Notes\nThe release adds a retry guard.' });
    expect(v.advance).toBe(true);
  });

  it('honours a custom minimum', () => {
    const v = guardStageSkip({ stage: 'document', output: 'one\ntwo', minLines: 3 });
    expect(v.advance).toBe(false);
  });

  it('names only implement as a NO-CHANGE stage', () => {
    expect([...NO_CHANGE_STAGES]).toEqual(['implement']);
  });
});

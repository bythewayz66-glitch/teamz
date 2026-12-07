import { describe, expect, it } from 'vitest';
import { checkDependencies, type StageSpec } from './stageDependency';

const s = (over: Partial<StageSpec> = {}): StageSpec => ({ stage: 'design', prompt: '', contextStages: [], ...over });

describe('checkDependencies', () => {
  it('passes a chain where every artefact is named upstream', () => {
    const r = checkDependencies([
      s({ stage: 'design', prompt: 'Design src/lib/queue.ts' }),
      s({ stage: 'build', prompt: 'Build src/lib/queue.ts', contextStages: ['design'] }),
    ]);
    expect(r.complete).toBe(true);
  });

  it('flags an artefact a stage names but its context does not', () => {
    const r = checkDependencies([
      s({ stage: 'design', prompt: 'Design the queue' }),
      s({ stage: 'build', prompt: 'Build src/lib/queue.ts', contextStages: ['design'] }),
    ]);
    expect(r.complete).toBe(false);
    expect(r.gaps[0].artefact).toBe('src/lib/queue.ts');
    expect(r.gaps[0].stage).toBe('build');
  });

  it('exempts the first stage — it has nothing upstream', () => {
    const r = checkDependencies([s({ stage: 'design', prompt: 'Design src/lib/queue.ts' })]);
    expect(r.complete).toBe(true);
  });

  it('follows a transitive chain', () => {
    const r = checkDependencies([
      s({ stage: 'design', prompt: 'Design src/lib/queue.ts' }),
      s({ stage: 'build', prompt: 'Build src/lib/queue.ts', contextStages: ['design'] }),
      s({ stage: 'implement', prompt: 'Implement src/lib/queue.ts', contextStages: ['build'] }),
    ]);
    expect(r.complete).toBe(true);
  });

  it('reports every gap, not just the first', () => {
    const r = checkDependencies([
      s({ stage: 'design', prompt: 'Design nothing' }),
      s({ stage: 'build', prompt: 'Build a.ts and b.ts', contextStages: ['design'] }),
    ]);
    expect(r.gaps).toHaveLength(2);
  });

  it('says how many gaps there are', () => {
    const r = checkDependencies([
      s({ stage: 'design', prompt: 'Design nothing' }),
      s({ stage: 'build', prompt: 'Build a.ts', contextStages: ['design'] }),
    ]);
    expect(r.reason).toContain('1 artefact');
  });

  it('passes an empty chain', () => {
    expect(checkDependencies([]).complete).toBe(true);
  });
});

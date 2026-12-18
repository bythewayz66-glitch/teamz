import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isNeedDuplicate, writeNeedFile } from '../../scripts/runner-lib';

// Dec 17 2026 heap-OOM regression: isNeedDuplicate must answer from a
// once-per-tick index, with identical semantics to the old full scan.
describe('need dedup index', () => {
  it('matches within 24h, ignores older, sees same-tick writes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'needs-'));
    mkdirSync(join(dir, 'done'));
    const now = Date.parse('2026-12-17T21:30:00Z');
    writeFileSync(
      join(dir, 'a.json'),
      JSON.stringify({ need: 'Stuck job X failed', source: 'need-router', at: new Date(now - 3600e3).toISOString() }),
    );
    writeFileSync(
      join(dir, 'done', 'b.json'),
      JSON.stringify({ need: 'Old need Y', source: 'need-router', at: new Date(now - 48 * 3600e3).toISOString() }),
    );
    expect(isNeedDuplicate(dir, 'stuck  job x   failed', now)).toBe(true);
    expect(isNeedDuplicate(dir, 'Old need Y', now)).toBe(false);
    expect(isNeedDuplicate(dir, 'Never written Z', now)).toBe(false);
    writeNeedFile(dir, { text: 'Fresh need W', source: 'need-router', kind: 'stuck', createJob: false }, now);
    expect(isNeedDuplicate(dir, 'Fresh need W', now)).toBe(true);
  });
});

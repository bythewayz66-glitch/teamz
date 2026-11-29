import { describe, expect, it } from 'vitest';
import { SITE_LINKS, runnerPill } from './siteNav';

describe('runnerPill', () => {
  it('is solid only for a fresh runner snapshot', () => {
    expect(runnerPill(true, false).grounded).toBe(true);
    expect(runnerPill(true, true).grounded).toBe(false);
    expect(runnerPill(false, false).grounded).toBe(false);
  });
  it('labels each state distinctly', () => {
    const texts = [runnerPill(true, false), runnerPill(true, true), runnerPill(false, false)].map((p) => p.text);
    expect(new Set(texts).size).toBe(3);
  });
});

describe('SITE_LINKS', () => {
  it('lists the three public domains', () => {
    expect(SITE_LINKS.map((l) => l.href)).toEqual([
      'https://mem20.com/',
      'https://shop.mem20.com/',
      'https://teamz.mem20.com/teamz/',
    ]);
  });
});

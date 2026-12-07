import { describe, expect, it } from 'vitest';
import { displayNameFor, uniqueNames } from './jobNaming';

describe('uniqueNames', () => {
  it('leaves distinct names alone', () => {
    const out = uniqueNames([{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }]);
    expect(out.map((n) => n.displayName)).toEqual(['Alpha', 'Beta']);
    expect(out.every((n) => !n.disambiguated)).toBe(true);
  });

  it('suffixes the second job with the same name', () => {
    const out = uniqueNames([{ id: 'a', name: 'Ship' }, { id: 'b', name: 'Ship' }]);
    expect(out[0].displayName).toBe('Ship');
    expect(out[1].displayName).toBe('Ship (2)');
    expect(out[1].disambiguated).toBe(true);
  });

  it('keeps counting for a third collision', () => {
    const out = uniqueNames([{ id: 'a', name: 'Ship' }, { id: 'b', name: 'Ship' }, { id: 'c', name: 'Ship' }]);
    expect(out[2].displayName).toBe('Ship (3)');
  });

  it('trims whitespace before comparing', () => {
    const out = uniqueNames([{ id: 'a', name: 'Ship' }, { id: 'b', name: '  Ship  ' }]);
    expect(out[1].displayName).toBe('Ship (2)');
  });

  it('names an unnamed job rather than showing a blank row', () => {
    const out = uniqueNames([{ id: 'a', name: '   ' }]);
    expect(out[0].displayName).toBe('(unnamed job)');
  });

  it('keeps the id on every row', () => {
    const out = uniqueNames([{ id: 'a', name: 'X' }]);
    expect(out[0].id).toBe('a');
  });
});

describe('displayNameFor', () => {
  it('returns the plain name when nothing earlier collides', () => {
    expect(displayNameFor({ id: 'b', name: 'Ship' }, [{ id: 'a', name: 'Other' }])).toBe('Ship');
  });

  it('returns the suffixed name when an earlier job collides', () => {
    expect(displayNameFor({ id: 'b', name: 'Ship' }, [{ id: 'a', name: 'Ship' }])).toBe('Ship (2)');
  });

  it('agrees with uniqueNames for the same input', () => {
    const jobs = [{ id: 'a', name: 'Ship' }, { id: 'b', name: 'Ship' }];
    const all = uniqueNames(jobs);
    expect(displayNameFor(jobs[1], [jobs[0]])).toBe(all[1].displayName);
  });
});

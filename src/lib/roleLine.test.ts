import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
// @ts-expect-error plain .mjs module shared with the endpoint
import { roleLine } from '../../scripts/agent-endpoint/role-line.mjs';

describe('roleLine — what each agent is for, sent with /runner-state', () => {
  it('takes the first sentence of the prompt', () => {
    expect(roleLine('You are Pricing Strategist, the owner of pricing. You never guess.')).toBe('You are Pricing Strategist, the owner of pricing.');
  });
  it('collapses whitespace, caps length and tolerates non-strings', () => {
    expect(roleLine('You are\n  Atlas.\nMore.')).toBe('You are Atlas.');
    expect(roleLine('x'.repeat(500)).length).toBe(200);
    expect(roleLine(undefined)).toBe('');
  });
  it('does not stop at a dot inside a word such as repo.json or v4.0.0', () => {
    expect(roleLine('You verify v4.0.0 against repo.json before acting. Then stop.')).toBe('You verify v4.0.0 against repo.json before acting.');
  });
  it('the shipped patch wires it into /runner-state', () => {
    const patch = readFileSync(join(process.cwd(), 'docs/patches/endpoint-role.patch'), 'utf-8');
    expect(patch).toContain("import { roleLine } from './role-line.mjs'");
    expect(patch).toContain('role: roleLine(a?.systemPrompt)');
  });
});

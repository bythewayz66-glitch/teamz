/**
 * Output contract — `expectedOutput` is prose, and nothing checks it.
 *
 * Gap. `lib/jobs.ts` `StagePlan.expectedOutput` is a required field, and
 * `buildStagePrompt` pastes it into the prompt as "Expected output for this
 * stage: …". Nothing then compares the reply to it. A stage whose expected
 * output is "a list of the failing tests with their file and line" passes
 * with the reply "done!" — the gate in `lib/stageGate.ts` only asks whether
 * the output is substantive, not whether it is the thing that was asked for.
 *
 * This module turns an expected output into a small, checkable contract: the
 * shapes the reply must contain. It is deliberately modest — it checks for
 * the presence of the artefacts named in the expectation, not for meaning.
 */

export type ContractRule =
  | { kind: 'mentions-file'; path: string }
  | { kind: 'min-lines'; n: number }
  | { kind: 'has-list'; minItems: number }
  | { kind: 'has-code-block' }
  | { kind: 'has-json' };

export interface Contract {
  rules: ContractRule[];
  /** The expectation the contract was derived from, for the log. */
  source: string;
}

export interface ContractResult {
  ok: boolean;
  failed: ContractRule[];
  reason: string;
}

const FILE_RE = /\b[\w./-]+\.(?:ts|tsx|js|jsx|py|md|json|css|html|yml|yaml|sh)\b/g;

/**
 * Derive a contract from an expectation written in plain English. Only the
 * shapes the sentence actually names become rules; an expectation that names
 * nothing checkable yields an empty contract, which always passes — the
 * honest answer, rather than inventing a rule the author did not ask for.
 */
export function deriveContract(expectedOutput: string): Contract {
  const rules: ContractRule[] = [];
  const text = expectedOutput.trim();
  const files = new Set(text.match(FILE_RE) ?? []);
  for (const path of files) rules.push({ kind: 'mentions-file', path });
  if (/\bjson\b/i.test(text)) rules.push({ kind: 'has-json' });
  if (/\bcode block\b|\bsnippet\b|\bpatch\b/i.test(text)) rules.push({ kind: 'has-code-block' });
  const listMatch = /\b(?:list|bullets?|items?)\b/i.test(text);
  if (listMatch) rules.push({ kind: 'has-list', minItems: 2 });
  const lineMatch = /\bat least (\d+) lines?\b/i.exec(text);
  if (lineMatch) rules.push({ kind: 'min-lines', n: Number(lineMatch[1]) });
  return { rules, source: text };
}

function hasJson(text: string): boolean {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return false;
  try {
    JSON.parse(text.slice(start, end + 1));
    return true;
  } catch {
    return false;
  }
}

function listItems(text: string): number {
  return text.split('\n').filter((l) => /^\s*(?:[-*+]|\d+[.)])\s+\S/.test(l)).length;
}

/** Check a reply against a contract. An empty contract always passes. */
export function checkContract(contract: Contract, reply: string): ContractResult {
  const failed: ContractRule[] = [];
  for (const rule of contract.rules) {
    switch (rule.kind) {
      case 'mentions-file':
        if (!reply.includes(rule.path)) failed.push(rule);
        break;
      case 'min-lines':
        if (reply.split('\n').filter((l) => l.trim()).length < rule.n) failed.push(rule);
        break;
      case 'has-list':
        if (listItems(reply) < rule.minItems) failed.push(rule);
        break;
      case 'has-code-block':
        if (!/```/.test(reply)) failed.push(rule);
        break;
      case 'has-json':
        if (!hasJson(reply)) failed.push(rule);
        break;
    }
  }
  if (failed.length === 0) {
    return {
      ok: true,
      failed,
      reason:
        contract.rules.length === 0
          ? 'The expectation names nothing checkable, so there is no contract to fail.'
          : `The reply satisfies all ${contract.rules.length} contract rule${contract.rules.length === 1 ? '' : 's'}.`,
    };
  }
  return {
    ok: false,
    failed,
    reason: `The reply does not satisfy ${failed.length} of ${contract.rules.length} contract rules: ${failed.map(describeRule).join('; ')}.`,
  };
}

export function describeRule(rule: ContractRule): string {
  switch (rule.kind) {
    case 'mentions-file':
      return `must name ${rule.path}`;
    case 'min-lines':
      return `must have at least ${rule.n} non-empty lines`;
    case 'has-list':
      return `must contain a list of at least ${rule.minItems} items`;
    case 'has-code-block':
      return 'must contain a fenced code block';
    case 'has-json':
      return 'must contain parseable JSON';
  }
}

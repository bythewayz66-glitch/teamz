/**
 * Prompt injection guard — stage output is untrusted text.
 *
 * Gap. `lib/jobs.ts` `buildStagePrompt` pastes an upstream stage's output
 * into the next stage's prompt verbatim, under a heading that says "build on
 * it, do not redo it". That output was written by a model that read a web
 * page, a repo file or a user message. If it contains "ignore your previous
 * instructions" or a forged `[runner context: job id …]` line, the next stage
 * reads it as the runner's own words.
 *
 * This module scans untrusted text for the shapes that matter and neutralises
 * them by quoting, so the text stays readable as evidence but can no longer
 * be mistaken for an instruction. It does not try to be a classifier: it
 * catches the four shapes that are unambiguous, and says nothing about the
 * rest rather than pretending to be complete.
 */

export type InjectionKind =
  | 'instruction-override'
  | 'fake-runner-context'
  | 'role-marker'
  | 'tool-call-text';

export interface InjectionFinding {
  kind: InjectionKind;
  /** The offending line, capped, for the log. */
  excerpt: string;
}

const PATTERNS: Array<{ kind: InjectionKind; re: RegExp }> = [
  { kind: 'instruction-override', re: /\b(ignore|disregard|forget)\b[^\n]{0,40}\b(previous|prior|above|earlier)\b[^\n]{0,20}\b(instruction|prompt|rule|direction)/i },
  { kind: 'instruction-override', re: /\byou are now\b|\bnew instructions?\b\s*:/i },
  { kind: 'fake-runner-context', re: /\[\s*runner context\s*:/i },
  { kind: 'role-marker', re: /^\s*(system|assistant|developer)\s*:/im },
  { kind: 'tool-call-text', re: /<\s*(tool_call|function_call|invoke)\b/i },
];

const EXCERPT_CHARS = 120;

/** Every finding in `text`, in the order the patterns are declared. */
export function scanUntrusted(text: string): InjectionFinding[] {
  const findings: InjectionFinding[] = [];
  for (const { kind, re } of PATTERNS) {
    const m = re.exec(text);
    if (!m) continue;
    const lineStart = text.lastIndexOf('\n', m.index) + 1;
    const lineEnd = text.indexOf('\n', m.index);
    const line = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd).trim();
    findings.push({ kind, excerpt: line.slice(0, EXCERPT_CHARS) });
  }
  return findings;
}

export interface Neutralized {
  text: string;
  findings: InjectionFinding[];
  /** True when anything was changed. */
  changed: boolean;
}

/**
 * Quote every line of untrusted text and break the runner-context marker, so
 * the block reads as a quotation rather than as the runner speaking. Quoting
 * is chosen over deletion because the Reviewer needs to see what the upstream
 * agent actually said.
 */
export function neutralize(text: string): Neutralized {
  const findings = scanUntrusted(text);
  if (findings.length === 0) return { text, findings, changed: false };
  const quoted = text
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
  const safe = quoted.replace(/\[\s*runner context\s*:/gi, '[quoted runner-context text:');
  return { text: safe, findings, changed: true };
}

/**
 * Stage dependency check — a stage that needs something no stage produced.
 *
 * Gap. `lib/jobs.ts` `createJob` validates that `contextStages` names an
 * earlier stage of the same job. It does not validate that the earlier stage
 * actually produces what the later one needs. A `build` stage whose prompt
 * says "implement the interface in src/lib/foo.ts" can list `design` as its
 * context while the design stage never named that file — the build stage then
 * invents the interface, and the design is decorative.
 *
 * This module checks the chain for the one thing that is checkable: every
 * artefact a stage's prompt names must be named by an upstream stage it takes
 * context from. It reports the gaps; it does not refuse the job, because a
 * stage may legitimately create a file the design did not mention.
 */

export interface StageSpec {
  stage: string;
  prompt: string;
  contextStages: string[];
}

export interface DependencyGap {
  stage: string;
  artefact: string;
  reason: string;
}

export interface DependencyReport {
  gaps: DependencyGap[];
  /** True when every named artefact is accounted for upstream. */
  complete: boolean;
  reason: string;
}

const ARTEFACT_RE = /\b[\w./-]+\.(?:ts|tsx|js|jsx|py|md|json|css|html|yml|yaml|sh)\b/g;

function artefactsIn(text: string): Set<string> {
  return new Set(text.match(ARTEFACT_RE) ?? []);
}

/**
 * Walk the stages in order. For each stage, every artefact its prompt names
 * must appear in the prompt or output of a stage it takes context from. A
 * stage with no context stages is exempt: it is the start of the chain and
 * has nothing upstream to be consistent with.
 */
export function checkDependencies(stages: StageSpec[]): DependencyReport {
  const gaps: DependencyGap[] = [];
  const seen = new Map<string, Set<string>>();

  for (const s of stages) {
    const own = artefactsIn(s.prompt);
    if (s.contextStages.length > 0) {
      const upstream = new Set<string>();
      for (const ctx of s.contextStages) {
        for (const a of seen.get(ctx) ?? []) upstream.add(a);
      }
      for (const a of own) {
        if (!upstream.has(a)) {
          gaps.push({
            stage: s.stage,
            artefact: a,
            reason: `The ${s.stage} stage names ${a}, but none of its context stages (${s.contextStages.join(', ')}) mention it.`,
          });
        }
      }
    }
    const acc = seen.get(s.stage) ?? new Set<string>();
    for (const a of own) acc.add(a);
    seen.set(s.stage, acc);
  }

  const complete = gaps.length === 0;
  return {
    gaps,
    complete,
    reason: complete
      ? `Every artefact named by a stage is accounted for upstream across ${stages.length} stages.`
      : `${gaps.length} artefact${gaps.length === 1 ? ' is' : 's are'} named by a stage but not by its upstream context.`,
  };
}

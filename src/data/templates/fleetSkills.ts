/**
 * ============================================================================
 *  Fleet skill vocabulary — the bridge between the two skill registries.
 * ============================================================================
 *
 *  Teamz has two skill vocabularies and, until this module, nothing joined
 *  them:
 *
 *    1. The **template registry** (`skills.ts`): 135 skills keyed
 *       `category.id` (e.g. `engineering.code-review`). The creation wizard,
 *       the SkillPicker, the bundles and the prompt composer all speak it.
 *    2. The **fleet catalog** (`skills-catalog.json`): 54 skills keyed by a
 *       bare name (e.g. `code-review`, `orchestration`). `scripts/
 *       assign-skills-permissions.mjs` writes these onto the 107 roster
 *       agents, and the runner endpoint renders them.
 *
 *  The two key sets do not overlap at all. That is a real defect, not a
 *  cosmetic one: `getSkillByKey('code-review')` throws, so every roster
 *  agent's skills fell through to a name-only fallback — opening Agent
 *  settings and saving silently dropped each skill's description, and
 *  "Add skill guidance to system prompt" appended bare names with no
 *  guidance. The SkillPicker could not show a roster agent's own skills as
 *  selected, because none of their keys exist in the registry it renders.
 *
 *  This module is the single place that knows both vocabularies. It never
 *  changes the 135-skill registry or the 15 bundles (their fingerprints are
 *  release-gated), and it never invents a skill: every entry below is copied
 *  verbatim from `skills-catalog.json`, and a test fails if the two drift.
 */

import { SKILLS } from './skills';

/** One skill as the fleet catalog declares it — bare key, label, description. */
export interface FleetSkill {
  /** Bare catalog key, e.g. `code-review`. */
  key: string;
  /** Human label, e.g. "Code Review". */
  label: string;
  /** What the skill actually does — the guidance line a prompt gets. */
  description: string;
}

/**
 * The 54 fleet skills, verbatim from `skills-catalog.json`.
 * Order matches the catalog so a diff against the JSON is readable.
 */
export const FLEET_SKILLS: FleetSkill[] = [
  { key: "orchestration", label: "Orchestration", description: "Running a fleet: assigning work, sequencing stages, unblocking stuck jobs." },
  { key: "triage", label: "Triage", description: "Reading the Build Room, sorting what needs assigning from what is blocked or gated." },
  { key: "review", label: "Review", description: "Final-check review: correctness, completeness, and whether the work matches the job." },
  { key: "code-review", label: "Code Review", description: "Reading diffs and code for correctness, blast radius, and minimal-change discipline." },
  { key: "debugging", label: "Debugging", description: "Tracing a failure to its root cause from logs, code, and live state." },
  { key: "testing", label: "Testing", description: "Writing and running tests; verifying a fix through the real call path." },
  { key: "frontend", label: "Frontend", description: "React UI, mobile layout, and the Teamz app surface." },
  { key: "backend", label: "Backend", description: "Server-side design: endpoints, services, and data flow." },
  { key: "api-design", label: "API Design", description: "Designing APIs and contracts between systems." },
  { key: "devops", label: "DevOps", description: "Deployments, services, systemd, and keeping jnet1 healthy." },
  { key: "security", label: "Security", description: "Threats, auth, secrets handling, and safe defaults." },
  { key: "data-engineering", label: "Data Engineering", description: "Pipelines, schemas, and data quality." },
  { key: "performance", label: "Performance", description: "Measuring and fixing speed, cost, and resource use." },
  { key: "documentation", label: "Documentation", description: "Writing docs that match the live system." },
  { key: "mobile", label: "Mobile", description: "Mobile apps and mobile-optimized web." },
  { key: "accessibility", label: "Accessibility", description: "Making the product usable by everyone." },
  { key: "infrastructure", label: "Infrastructure", description: "Servers, networks, storage, and capacity planning." },
  { key: "observability", label: "Observability", description: "Logs, metrics, and knowing what the system is doing." },
  { key: "migration", label: "Migration", description: "Moving systems and data without breaking them." },
  { key: "release-mgmt", label: "Release Management", description: "Shipping: staging, rollout, rollback, and the governed push." },
  { key: "research", label: "Research", description: "Finding real answers from live sources and verifying them." },
  { key: "fact-checking", label: "Fact-Checking", description: "Checking claims against code, tree, git history, and the live surface." },
  { key: "data-analysis", label: "Data Analysis", description: "Turning usage, finance, and product data into answers." },
  { key: "market-research", label: "Market Research", description: "Markets, competitors, and pricing." },
  { key: "drift-monitoring", label: "Drift Monitoring", description: "Spotting when docs, code, or the live surface drift apart." },
  { key: "model-eval", label: "Model Evaluation", description: "Evaluating LLM behavior, prompts, and outputs." },
  { key: "writing", label: "Writing", description: "Clear, direct prose for users and the team." },
  { key: "technical-writing", label: "Technical Writing", description: "Explaining the system precisely for builders." },
  { key: "editing", label: "Editing", description: "Tightening copy and catching errors." },
  { key: "seo", label: "SEO", description: "Search visibility: keywords, structure, and content." },
  { key: "social-media", label: "Social Media", description: "Posting and community on social channels." },
  { key: "video", label: "Video", description: "Video production: scripting, editing, and delivery." },
  { key: "podcast", label: "Podcast", description: "Audio production and podcast episodes." },
  { key: "tutorial", label: "Tutorials", description: "Teaching the product step by step." },
  { key: "conversation-design", label: "Conversation Design", description: "Designing how agents and users talk to each other." },
  { key: "sales", label: "Sales", description: "Selling mem20: outreach, demos, and closing." },
  { key: "marketing", label: "Marketing", description: "Positioning, campaigns, and growth." },
  { key: "pricing", label: "Pricing", description: "Pricing, packaging, and the finance model." },
  { key: "finance", label: "Finance", description: "Budgets, billing, and financial analysis." },
  { key: "legal", label: "Legal", description: "Legal review: terms, compliance, and risk." },
  { key: "compliance", label: "Compliance", description: "Rules, audits, and staying inside them." },
  { key: "customer-success", label: "Customer Success", description: "Keeping users happy and unblocked." },
  { key: "partnerships", label: "Partnerships", description: "Finding and managing partners and affiliates." },
  { key: "investor-relations", label: "Investor Relations", description: "Investors, grants, and fundraising." },
  { key: "procurement", label: "Procurement", description: "Vendors, buying, and supplier management." },
  { key: "risk-mgmt", label: "Risk Management", description: "Spotting and sizing risks before they land." },
  { key: "project-mgmt", label: "Project Management", description: "Plans, deadlines, and keeping work moving." },
  { key: "ethics", label: "Ethics", description: "Fairness, honesty, and doing right by users." },
  { key: "prompt-engineering", label: "Prompt Engineering", description: "Writing prompts that finish in a handful of calls." },
  { key: "memory-curation", label: "Memory Curation", description: "Keeping mem20's memories clean, grounded, and useful." },
  { key: "onboarding", label: "Onboarding", description: "Bringing new people and agents up to speed." },
  { key: "community", label: "Community", description: "Running the community: forums, support, and moderation." },
  { key: "incident-response", label: "Incident Response", description: "Responding when something breaks in production." },
  { key: "opportunity-hunting", label: "Opportunity Hunting", description: "Hunting real code opportunities in the estate: evidence-cited, deduped, filed as needs for Dreamz/fleetz — never submissions, spending, or public action." },
];

const FLEET_BY_KEY = new Map(FLEET_SKILLS.map((s) => [s.key, s]));

/** True when `key` is a bare fleet-catalog key (not a `category.id` registry key). */
export function isFleetSkillKey(key: string): boolean {
  return FLEET_BY_KEY.has(key);
}

/** The fleet skill for a bare key, or undefined. */
export function getFleetSkill(key: string): FleetSkill | undefined {
  return FLEET_BY_KEY.get(key);
}

/** Where a resolved skill came from — useful for honest UI copy. */
export type SkillSource = 'registry' | 'fleet' | 'unknown';

export interface ResolvedSkill {
  /** Display name. For an unknown key this is a title-cased form of the key. */
  name: string;
  /** Real guidance, when either vocabulary knows the key. */
  description?: string;
  source: SkillSource;
}

/**
 * Resolve a skill key from EITHER vocabulary.
 *
 * Registry keys (`category.id`) win, then bare fleet keys, then an honest
 * fallback that title-cases the key and reports `source: 'unknown'` — so a
 * caller can tell "we know this skill" from "we only have its name" instead
 * of silently treating both the same.
 */
export function resolveSkillKey(key: string): ResolvedSkill {
  const registry = SKILLS[key];
  if (registry) {
    return { name: registry.name, description: registry.description, source: 'registry' };
  }
  const fleet = FLEET_BY_KEY.get(key);
  if (fleet) {
    return { name: fleet.label, description: fleet.description, source: 'fleet' };
  }
  const raw = key.split('.').pop() ?? key;
  const name = raw
    .replace(/[-_]/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
  return { name, source: 'unknown' };
}

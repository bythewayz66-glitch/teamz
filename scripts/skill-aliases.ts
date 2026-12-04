/**
 * Keyword → skill-key alias map for deterministic agent matching
 * (LLM-to-runtime rewrite, Dec 3 2026).
 *
 * The Orchestrator LLM used to match a need to an agent by improvising
 * a keyword ("billing" → the Stripe agent). Code cannot improvise, so
 * this checked-in map covers the synonyms. Keys are lowercase need-text
 * keywords; values are skill keys from `skills-catalog.json`
 * (`AgentSkill.key`, `src/types.ts`). Unknown keywords score 0 rather
 * than inventing a match, and every score-0 need is logged by the need
 * router so this map grows from real misses, never from guessing.
 *
 * Empty map = skill-key matching only, never a block.
 */

/** Keyword (lowercase, singular) → skill key in skills-catalog.json. */
export const SKILL_ALIASES: Readonly<Record<string, string>> = {
  // Frontend / UI
  frontend: 'frontend',
  react: 'frontend',
  ui: 'frontend',
  mobile: 'mobile',
  // Backend / APIs
  backend: 'backend',
  api: 'api-design',
  server: 'backend',
  // Quality
  qa: 'testing',
  test: 'testing',
  testing: 'testing',
  review: 'code-review',
  'code-review': 'code-review',
  // Docs / writing
  docs: 'documentation',
  doc: 'documentation',
  documentation: 'documentation',
  guide: 'documentation',
  tutorial: 'tutorial',
  writing: 'writing',
  writer: 'writing',
  copy: 'editing',
  editing: 'editing',
  // Fixing / debugging
  debug: 'debugging',
  bug: 'debugging',
  blocking: 'debugging', // gap-detection text ("find what is blocking it") is debugging work
  debugging: 'debugging',
  fix: 'debugging',
  // Delivery
  deploy: 'devops',
  deployment: 'devops',
  devops: 'devops',
  infra: 'infrastructure',
  infrastructure: 'infrastructure',
  release: 'release-mgmt',
  ship: 'release-mgmt',
  // Money
  billing: 'finance',
  stripe: 'finance',
  payment: 'finance',
  pricing: 'pricing',
  finance: 'finance',
  sales: 'sales',
  // Reach
  marketing: 'marketing',
  seo: 'seo',
  social: 'social-media',
  video: 'video',
  podcast: 'podcast',
  // System qualities
  security: 'security',
  performance: 'performance',
  slow: 'performance',
  speed: 'performance',
  data: 'data-engineering',
  pipeline: 'data-engineering',
  research: 'research',
  drift: 'drift-monitoring',
  incident: 'incident-response',
  outage: 'incident-response',
  memory: 'memory-curation',
  onboarding: 'onboarding',
  legal: 'legal',
  support: 'customer-success',
  customer: 'customer-success',
  // Coordination
  triage: 'triage',
  orchestration: 'orchestration',
  project: 'project-mgmt',
};

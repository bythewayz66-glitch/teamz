#!/usr/bin/env node
/**
 * ============================================================================
 *  Declare how each inventoried credential resolves.
 * ============================================================================
 *
 *  `docs/credential-inventory.json` records PRESENCE — whether a file exists
 *  on jnet1. That is not RESOLUTION: whether the code that needs it can
 *  actually reach a declared source. The audit answers that question, but an
 *  answer is not a decision — a CI gate that fails on "unresolved" needs to
 *  know which states are accepted, and why.
 *
 *  This script writes the decision into the inventory, one line per
 *  credential, so the gate checks a CLAIM against evidence instead of
 *  guessing from an absence. It is idempotent and re-runnable; edit the table
 *  below and re-run when a credential's situation changes.
 *
 *  States (see RESOLUTION_STATES in scripts/audit-roster.mjs):
 *    repo     — consumed in code, reachable from this repo (env or deploy unit)
 *    external — consumed in code, reached through a mechanism outside this repo
 *    manual   — no repo code consumes it; a human or an external service uses it
 *    blocked  — consumed in code, value known missing, accepted as a blocker
 *
 *  Usage: node scripts/declare-credential-resolution.mjs [--dry-run]
 */

import { readFileSync, writeFileSync } from 'node:fs';

const DRY_RUN = process.argv.includes('--dry-run');
const PATH = new URL('../docs/credential-inventory.json', import.meta.url);

const DECLARATIONS = {
  'stripe-secret-key': {
    resolution: 'blocked',
    resolutionNote:
      'create-stripe-prices.py reads STRIPE_SECRET_KEY from /opt/mem20/secrets/.env, and that file does not exist on jnet1 (inventory status: missing). The code path is real and the value is genuinely absent — this is the declared blocker for the live shop deploy, not an untracked dependency.',
  },
  'stripe-publishable-key': {
    resolution: 'blocked',
    resolutionNote:
      'Same file and the same blocker as stripe-secret-key: consumed by the shop checkout path, and /opt/mem20/secrets/.env does not exist on jnet1.',
  },
  'github-token': {
    resolution: 'external',
    resolutionNote:
      'Consumed by the governed push path (docs/PUSH_PATH.md) through root gh auth on jnet1. The value never leaves root files, so this repo cannot confirm it.',
  },
  'cloudflare-api-token': {
    resolution: 'manual',
    resolutionNote:
      'Token files exist on jnet1 and are root-held. No code under scripts/, src/, deploy/ or server/ consumes them: DNS is managed by hand, and on the VM by the Muse Cloudflare connector. Manual by design — not an unclaimed automated dependency.',
  },
  'pollinations-api-key': {
    resolution: 'external',
    resolutionNote:
      'Consumed by scripts/agent-endpoint/agent.mjs (POLLINATIONS_API_KEY), reached through the systemd EnvironmentFile /etc/teamz-agent.env documented in deploy/teamz-agent.service. Unset today, so the endpoint runs on the anonymous tier.',
  },
  'ionos-credentials': {
    resolution: 'manual',
    resolutionNote:
      'Held by Jesse in the IONOS account. No repo code can or should reach a registrar credential; nameservers were switched by hand on Nov 25, 2026.',
  },
  'teamily-server-key': {
    resolution: 'manual',
    resolutionNote:
      'No Teamily link exists and none is being built. Nothing consumes it; Jesse places it via the secure flow only if that changes.',
  },
  'agensi-oauth': {
    resolution: 'manual',
    resolutionNote:
      'A Muse connector on the VM, not a jnet1 artifact. No repo code consumes it.',
  },
};

const inventory = JSON.parse(readFileSync(PATH, 'utf-8'));

const missing = inventory.credentials.filter((c) => !DECLARATIONS[c.id]);
const orphaned = Object.keys(DECLARATIONS).filter(
  (id) => !inventory.credentials.some((c) => c.id === id),
);
if (missing.length) {
  console.error(`no declaration for: ${missing.map((c) => c.id).join(', ')}`);
  process.exit(1);
}
if (orphaned.length) {
  console.error(`declaration for a credential not in the inventory: ${orphaned.join(', ')}`);
  process.exit(1);
}

for (const credential of inventory.credentials) {
  const { resolution, resolutionNote } = DECLARATIONS[credential.id];
  credential.resolution = resolution;
  credential.resolutionNote = resolutionNote;
}

inventory.resolutionRule =
  'Every credential declares a resolution state: repo (consumed in code and reachable from this repo), external (consumed in code, reached through a mechanism outside this repo), manual (no repo code consumes it; a human or an external service uses it), or blocked (consumed in code, the value is known missing, and it is accepted as a blocker). `node scripts/audit-roster.mjs --check` verifies each declaration against the evidence and fails when a credential is undeclared or its declaration is contradicted.';

if (DRY_RUN) {
  for (const c of inventory.credentials) {
    console.log(`${c.id.padEnd(24)} ${DECLARATIONS[c.id].resolution}`);
  }
  console.log('dry run only — nothing written');
} else {
  writeFileSync(PATH, `${JSON.stringify(inventory, null, 2)}\n`, 'utf-8');
  console.log(`declared resolution for ${inventory.credentials.length} credentials`);
}

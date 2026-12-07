#!/usr/bin/env node
/**
 * build-blocked-paths.mjs — generate the blocked-path table for the
 * non-TypeScript consumers of the governed push path.
 *
 * `src/lib/blockedPathGuard.ts` is the single source. This script bundles
 * that module with esbuild (already a devDependency), imports the bundle,
 * and writes `scripts/blocked-paths.generated.json` next to the two
 * consumers that need it:
 *
 *   scripts/push-mem20.py            (the privileged push script)
 *   scripts/agent-endpoint/agent.mjs (stage_patch)
 *
 * Run it after editing the table:
 *
 *   npm run build:blocked-paths
 *
 * `src/lib/blockedPathGuard.test.ts` fails when the committed JSON does not
 * match the constants, so a forgotten run is a red test, not a silent drift.
 * `--check` writes nothing and exits 1 on drift (for CI).
 */
import { build } from 'esbuild';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..');
const SOURCE = join(ROOT, 'src/lib/blockedPathGuard.ts');
const TARGET = join(HERE, 'blocked-paths.generated.json');

const check = process.argv.includes('--check');

const dir = await mkdtemp(join(tmpdir(), 'blocked-paths-'));
const bundle = join(dir, 'guard.mjs');
try {
  await build({
    entryPoints: [SOURCE],
    outfile: bundle,
    bundle: true,
    format: 'esm',
    platform: 'node',
    logLevel: 'warning',
  });
  const mod = await import(pathToFileURL(bundle).href);
  const table = mod.blockedPathTable();
  const text = `${JSON.stringify(table, null, 2)}\n`;

  if (check) {
    let current = '';
    try {
      current = await readFile(TARGET, 'utf8');
    } catch {
      current = '';
    }
    if (current !== text) {
      console.error(
        `blocked-paths.generated.json is stale — run: npm run build:blocked-paths`,
      );
      process.exit(1);
    }
    console.log('blocked-paths.generated.json is current');
  } else {
    await writeFile(TARGET, text, 'utf8');
    console.log(`wrote ${TARGET} (version ${table.version})`);
  }
} finally {
  await rm(dir, { recursive: true, force: true });
}

/**
 * Headless render check for the live stats bar.
 *
 * Serves the built `dist/` with the three runner routes stubbed from a real
 * snapshot file, loads the app in Chromium, and screenshots it. This is a
 * local verification aid, not part of the app: it proves the bar renders the
 * runner's numbers (and says "reading the runner…" when it cannot), and it
 * catches a crash or a literal escape sequence on first paint.
 *
 * Usage: node scripts/render-check.mjs <runner-state.json> [out.png]
 */
import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { extname, join } from 'node:path';
import { chromium } from 'playwright';

const statePath = process.argv[2];
const outPath = process.argv[3] ?? '/tmp/teamz-stats.png';
if (!statePath || !existsSync(statePath)) {
  console.error('usage: node scripts/render-check.mjs <runner-state.json> [out.png]');
  process.exit(2);
}
const state = JSON.parse(readFileSync(statePath, 'utf8'));
const dist = new URL('../dist/', import.meta.url).pathname;

const TYPES = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const server = createServer((req, res) => {
  const url = (req.url ?? '/').split('?')[0];
  if (url === '/teamz/api/runner-state') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(state));
    return;
  }
  if (url === '/teamz/api/usage') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(state.__usage ?? { date: '2026-12-07', byAgent: {} }));
    return;
  }
  // /teamz/api/health, /dreams, /liveness: not proxied in this stub.
  if (url.startsWith('/teamz/api/')) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"not found"}');
    return;
  }
  const rel = url === '/' || url === '/teamz/' || url === '/teamz' ? 'index.html' : url.replace(/^\/teamz\//, '');
  const file = join(dist, rel);
  if (!existsSync(file)) {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(readFileSync(join(dist, 'index.html')));
    return;
  }
  res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
  res.end(readFileSync(file));
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const { port } = server.address();

const browser = await chromium.launch({
  // The sandbox ships an older headless shell than this Playwright build
  // expects; point at the one that is actually installed.
  executablePath:
    process.env.CHROME_PATH ||
    '/root/.cache/ms-playwright/chromium_headless_shell-1181/chrome-linux/headless_shell',
});
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text());
});

await page.goto(`http://127.0.0.1:${port}/teamz/`, { waitUntil: 'networkidle' });
await page.waitForTimeout(1200);

const bar = await page.locator('.live-stats').first().innerText().catch(() => '(no .live-stats)');
const brand = await page.locator('.brand-copy span').first().innerText().catch(() => '(no brand line)');
const body = await page.locator('body').innerText();
await page.screenshot({ path: outPath, fullPage: false });

console.log('STATS BAR:\n' + bar);
console.log('BRAND LINE: ' + brand);
console.log('LITERAL ESCAPES PRESENT: ' + /\\u[0-9a-f]{4}/i.test(body));
console.log('PAGE ERRORS: ' + (errors.length ? errors.join(' | ') : 'none'));
console.log('SCREENSHOT: ' + outPath);

await browser.close();
server.close();

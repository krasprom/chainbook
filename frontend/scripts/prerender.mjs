// Post-build prerender of the public routes so non-JS crawlers (all AI
// crawlers, social unfurl bots, weaker search engines) get real HTML instead
// of an empty SPA shell. Uses the system Chrome via puppeteer-core — no
// bundled-Chromium download; GitHub Actions runners and dev machines both
// ship Chrome. Fail-soft by design: if Chrome is missing the build still
// succeeds and Caddy's try_files falls back to the SPA shell.
//
// Output mapping (Caddy: rewrite / -> /home.html; try_files {path} {path}.html /index.html):
//   /         -> dist/home.html     (index.html itself stays the SPA shell for app routes)
//   /faq      -> dist/faq.html
//   /login    -> dist/login.html
//   /register -> dist/register.html
import { preview } from 'vite';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROUTES = [
  { route: '/', file: 'home.html' },
  { route: '/faq', file: 'faq.html' },
  { route: '/login', file: 'login.html' },
  { route: '/register', file: 'register.html' },
  { route: '/tools/export-solana-transactions-csv', file: 'tools/export-solana-transactions-csv.html' },
  { route: '/tools/solana-wallet-balance-on-date', file: 'tools/solana-wallet-balance-on-date.html' },
];
const ORIGIN = 'https://chainbook.me';
const distDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');

let puppeteer;
try {
  puppeteer = (await import('puppeteer-core')).default;
} catch {
  console.warn('[prerender] puppeteer-core not installed — skipping prerender');
  process.exit(0);
}

const server = await preview({ preview: { port: 0, host: '127.0.0.1' } });
const base = server.resolvedUrls?.local?.[0]?.replace(/\/$/, '');
if (!base) {
  console.warn('[prerender] vite preview gave no URL — skipping prerender');
  server.httpServer.close();
  process.exit(0);
}

let browser;
try {
  browser = await puppeteer.launch({ channel: 'chrome', headless: true });
} catch (err) {
  console.warn(`[prerender] Chrome not available (${err.message}) — skipping prerender`);
  server.httpServer.close();
  process.exit(0);
}

try {
  const page = await browser.newPage();
  // Don't let CI prerender runs register as traffic in Google Analytics —
  // the gtag <script> stays in the snapshot untouched, only the network
  // calls are blocked here.
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const host = new URL(req.url()).hostname;
    if (host.endsWith('googletagmanager.com') || host.endsWith('google-analytics.com')) {
      void req.abort();
    } else {
      void req.continue();
    }
  });
  for (const { route, file } of ROUTES) {
    await page.goto(`${base}${route}`, { waitUntil: 'networkidle0', timeout: 30_000 });
    // The app is mounted once #app has children; title/meta are already set
    // by the router's afterEach at this point.
    await page.waitForFunction(() => document.querySelector('#app')?.children.length, {
      timeout: 15_000,
    });
    let html = await page.content();
    // The static head claims canonical "/" — point each prerendered page at
    // its own URL so Google doesn't fold /faq into the homepage.
    if (route !== '/') {
      html = html
        .replaceAll(`<link rel="canonical" href="${ORIGIN}/">`, `<link rel="canonical" href="${ORIGIN}${route}">`)
        .replaceAll(`<meta property="og:url" content="${ORIGIN}/">`, `<meta property="og:url" content="${ORIGIN}${route}">`);
    }
    const outPath = path.join(distDir, file);
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, '<!DOCTYPE html>\n' + html.replace(/^<!DOCTYPE html>/i, '').trimStart());
    console.log(`[prerender] ${route} -> dist/${file} (${(html.length / 1024).toFixed(0)} KB)`);
  }
} finally {
  await browser.close();
  server.httpServer.close();
}

// Generates labelled PNG placeholders (one per screenshot slot) by rendering a
// small HTML card in headless Chrome and screenshotting it. Replace any
// generated file under screenshots/ with a real capture of the same name and
// rebuild the deck — no Markdown edits needed.
import { execFile } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { promisify } from 'node:util';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, 'screenshots');
mkdirSync(outDir, { recursive: true });

const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

// name → { label, ratio: 'wide' (16:9-ish) | 'snap' (short-wide, stacks 2-up
// on slide 4) | 'tall' (4:3) | 'sq' }
const shots = [
  ['01-ledger',          'TransfersView — the clean ledger',           'wide'],
  ['02-collapse',        'Swap expanded to its legs',                   'sq'],
  ['03-spoof',           'Spoof-tagged poisoned row',                   'sq'],
  ['04-dashboard',       'Dashboard — KPIs + holdings chart',           'wide'],
  ['05-defi',            'DeFi tab — Kamino · Meteora · Jupiter',       'sq'],
  ['06-staking',         'Native staking accounts',                     'sq'],
  ['07-snapshot',        'SnapshotView — assets on a chosen date',      'snap'],
  ['08-snapshot-export', 'Snapshot date picker + CSV export',           'snap'],
  ['09-reports',         'ReportsView — jurisdiction · period · export', 'wide'],
  ['10-8949',            'Form 8949 / §23 cost-basis output',           'sq'],
  ['11-caveats',         'Caveats — pull missing prices',               'sq'],
  ['12-settings',        'Settings — wallets · categories · rules · backup', 'settings'],
  ['13-encryption',      'Label encryption — recovery code screen',     'settings'],
];

// 'snap' is short enough that two fill the slide-4 column width and still
// stack inside the frame (a 16:9 'wide' has to be shrunk, leaving side bars).
const dims = { wide: [1280, 720], snap: [1280, 560], tall: [1000, 760], sq: [760, 560], settings: [1180, 900] };

function html(label, w, h, file) {
  return `<!doctype html><meta charset="utf-8">
<style>
  @import url('https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;600&display=swap');
  html,body{margin:0}
  /* Flat fill, no grid/gradient — keeps the PNG tiny (these are temporary
     placeholders; a real screenshot replaces each one). */
  .card{
    width:${w}px;height:${h}px;box-sizing:border-box;
    display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;
    background:#f3f4ee;
    font-family:'Space Grotesk',sans-serif;color:#9b9d8f;
  }
  .tag{font-weight:600;font-size:13px;letter-spacing:.1em;text-transform:uppercase;color:#3e6a40}
  .label{font-weight:600;font-size:${Math.round(w/28)}px;color:#5f6356;max-width:82%;text-align:center;line-height:1.2;letter-spacing:-0.01em}
  .hint{font-size:12px;color:#b9bbac}
</style>
<div class="card">
  <div class="tag">screenshot</div>
  <div class="label">${label}</div>
  <div class="hint">replace screenshots/${file}.png</div>
</div>`;
}

for (const [file, label, ratio] of shots) {
  const [w, h] = dims[ratio];
  const tmp = join(here, `.ph-${file}.html`);
  writeFileSync(tmp, html(label, w, h, file));
  const out = join(outDir, `${file}.png`);
  await run(CHROME, [
    '--headless', '--disable-gpu', '--hide-scrollbars',
    `--screenshot=${out}`,
    `--window-size=${w},${h}`,
    '--default-background-color=00000000',
    `file://${tmp}`,
  ]).catch((e) => { console.error(file, e.stderr || e.message); });
  rmSync(tmp, { force: true });
  console.log('✓', out);
}

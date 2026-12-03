---
marp: true
paginate: true
size: 16:9
title: Chainbook — Personal accounting for Solana wallets
author: Chainbook
style: |
  @import url('https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@400;500;600;700&family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap');
  :root {
    --bg: #f7f6f1;
    --ink: #15180f;
    --muted: #5f6356;
    --faint: #9b9d8f;
    --line: #e1e2d6;
    --accent: #3e6a40;     /* site success green */
    --accent-deep: #2e5230;
    --panel: #ecede4;
  }
  section {
    /* Flat, faintly-green fill — a SOLID color renders as vector (zero
       rasterized background images), so the PDF stays light and paints
       instantly. The green identity lives in the text, kickers and rules. */
    background: #eef1ea;
    color: var(--ink);
    font-family: 'Inter', -apple-system, sans-serif;
    font-size: 17px;
    line-height: 1.5;
    letter-spacing: -0.011em;
    padding: 0;
    display: block;
  }
  /* outer frame */
  section::before {
    content: '';
    position: absolute; inset: 30px;
    border: 1px solid var(--line);
    pointer-events: none;
  }
  .wrap { padding: 58px 70px; height: 100%; box-sizing: border-box; }
  /* kicker: section name + a hairline rule to the edge. No numbers. */
  .kicker {
    display: flex; align-items: center; gap: 14px;
    margin: 0 0 16px; color: var(--accent);
    font-family: 'Space Grotesk', sans-serif;
    font-weight: 600; font-size: 14px; letter-spacing: 0.04em; text-transform: uppercase;
  }
  .kicker .n { display: none; }
  .kicker::after { content: ''; flex: 1; height: 1px; background: var(--line); }
  h1 { font-family: 'Space Grotesk', sans-serif; font-size: 58px; font-weight: 600; letter-spacing: -0.02em; line-height: 1.0; margin: 0 0 12px; color: var(--ink); }
  /* brand wordmark on the title slide, in place of the text "Chainbook" */
  .logo { display: block; width: 660px; max-width: 80%; height: auto; margin: 6px 0 16px; }
  h2 { font-family: 'Space Grotesk', sans-serif; font-size: 35px; font-weight: 600; letter-spacing: -0.018em; line-height: 1.06; margin: 0 0 16px; color: var(--ink); }
  h3 { font-size: 15px; font-weight: 600; margin: 0 0 4px; color: var(--ink); }
  p { margin: 7px 0; }
  strong { font-weight: 600; color: #000; }
  em { font-style: normal; color: var(--muted); }
  a { color: var(--accent); text-decoration: none; }
  ul { margin: 8px 0; padding-left: 0; list-style: none; }
  li { margin: 9px 0; padding-left: 20px; position: relative; }
  li::before { content: ''; position: absolute; left: 0; top: 12px; width: 7px; height: 1.5px; background: var(--accent); }
  code { font-family: 'JetBrains Mono', monospace; background: var(--panel); padding: 1px 6px; border-radius: 4px; font-size: 0.82em; }
  .lead { color: var(--muted); font-size: 23px; font-weight: 400; line-height: 1.34; letter-spacing: -0.008em; }
  .dim { color: var(--muted); font-size: 15px; }
  /* two-column feature layout */
  .feat { display: grid; grid-template-columns: 0.82fr 1.18fr; gap: 48px; height: 100%; align-items: start; }
  .feat .copy { padding-top: 4px; }
  .feat .shots { display: grid; gap: 16px; }
  /* screenshot frame — wraps an <img>; swap the PNG to replace a shot.
     NO box-shadow. Chrome's print-to-PDF emits soft shadows in a form some
     viewers (Preview/Acrobat) paint as a hard grey rounded box, and gs
     flattens them into a grey halo. Keep it flat — the hairline border frames. */
  .shot {
    border: 1.5px solid #c3c5b3; border-radius: 10px; overflow: hidden;
    line-height: 0; background: #fff; padding: 4px;
  }
  .shot img { display: block; width: 100%; height: auto; border-radius: 6px; }
  /* slide 4 stacks two full-width shots — cap each so the pair always
     fits inside the frame (the big+row2 slides don't need this). */
  section.snaps .shot img { width: auto; max-width: 100%; max-height: 285px; margin: 0 auto; }
  /* slide 6 (Settings) shows one hero shot — centre it vertically in the column. */
  section.settings .shots { height: 100%; align-content: center; }
  section.settings .shot img { width: auto; max-width: 100%; max-height: 500px; margin: 0 auto; }
  .cap { font-family: 'JetBrains Mono', monospace; font-size: 12px; color: var(--faint); margin: 4px 2px 0; }
  .stack3 { display: grid; gap: 12px; }
  .row2 { display: grid; grid-template-columns: 1fr 1fr; gap: 14px; }
  /* full feature-set slide: three columns, each with stacked sections */
  .grid4 { display: grid; grid-template-columns: repeat(3, 1fr); gap: 14px 40px; margin-top: 20px; }
  .grid4 h3 { font-size: 14px; text-transform: uppercase; letter-spacing: 0.09em; color: var(--accent); margin: 16px 0 6px; }
  .grid4 h3:first-child { margin-top: 0; }
  .grid4 .tight { margin: 0; }
  .grid4 .tight li { font-size: 15px; line-height: 1.38; margin: 4px 0; padding-left: 16px; color: var(--ink); }
  .grid4 .tight li::before { top: 9px; width: 6px; }
  .grid4 code { font-size: 12.5px; padding: 0 4px; }
  table { border-collapse: collapse; font-size: 18px; width: 100%; }
  td, th { border-bottom: 1px solid var(--line); padding: 9px 4px; text-align: left; vertical-align: top; }
  th { color: var(--muted); font-weight: 500; font-size: 14px; text-transform: uppercase; letter-spacing: 0.06em; }
  .tag { font-family: 'JetBrains Mono', monospace; font-size: 12px; color: var(--accent); }
  footer { color: var(--faint); font-size: 12px; font-family: 'JetBrains Mono', monospace; letter-spacing: 0.08em; }
  section::after { color: var(--faint); font-family: 'JetBrains Mono', monospace; font-weight: 400; right: 50px; bottom: 42px; }
footer: "CHAINBOOK · CHAINBOOK.ME"
---

<!-- _paginate: false -->
<!-- _footer: "" -->

<div class="wrap">

<p class="kicker">Personal accounting for Solana</p>

<img class="logo" src="chianbook-logo2.svg" alt="Chainbook" />

<p class="lead">Every transfer, swap, and stake across all your wallets —<br>sorted, priced, named, and de-spammed in one ledger.</p>

<br>

<p class="dim">chainbook.me · live</p>

</div>

---

<div class="wrap">
<div class="feat">
<div class="copy">

<p class="kicker">Transfers</p>

## What changed only

A clean, chronological feed of **what came in and what went out**&nbsp;—&nbsp;nothing&nbsp;else.

- **Net-collapse** — a multi-leg swap shows as two rows: one in, one out, USD-matched. Flash-loans collapse the same way.
- **Anti-spam** — address-poisoning and dust are detected at ingestion and hidden by default.
- **Named counterparties** — your wallets, contacts, known protocols, `.sol` domains.

<p class="dim">The noise is gone. What's left reads like a bank statement.</p>

</div>
<div class="shots">

<div class="shot"><img src="screenshots/01-ledger.png" alt="TransfersView — clean ledger" /></div>

<div class="row2">
<div class="shot"><img src="screenshots/02-collapse.png" alt="Swap expanded to legs" /></div>
<div class="shot"><img src="screenshots/03-spoof.png" alt="Spoof tagged" /></div>
</div>

</div>
</div>
</div>

---

<div class="wrap">
<div class="feat">
<div class="copy">

<p class="kicker">Portfolio</p>

## Your Holdings, DeFi, and Staking — All in one place

A live picture of your net worth across all wallets, including
positions that explorers don't show.

- **Holdings** reconstructed from history, anchored to the real on-chain balance.
- **DeFi discovery** — Kamino, Meteora, Jupiter: lending, vaults, CLMM, perps, limit orders, DCA.
- **Staking** — native stake accounts included.
- **Trends** — value over time, KPIs, asset mix, top counterparties.

</div>
<div class="shots">

<div class="shot"><img src="screenshots/04-dashboard.png" alt="Dashboard KPIs + holdings chart" /></div>

<div class="row2">
<div class="shot"><img src="screenshots/05-defi.png" alt="DeFi tab" /></div>
<div class="shot"><img src="screenshots/06-staking.png" alt="Staking accounts" /></div>
</div>

</div>
</div>
</div>

---

<!-- _class: snaps -->

<div class="wrap">
<div class="feat">
<div class="copy">

<p class="kicker">Snapshots</p>

## Net worth on any date

Pick a date — see **every asset the wallet held on that day**, with a historic price.

- Holdings backtracked to the chosen time period.
- USD value per asset using historical prices.
- **Export to CSV** with the caveats baked in as comments — the disclosure travels with the file.

<p class="dim">For an accountant, an audit, or a year-end position.</p>

</div>
<div class="shots">

<div class="shot"><img src="screenshots/07-snapshot.png" alt="Snapshot — assets on a date" /></div>

<div class="shot"><img src="screenshots/08-snapshot-export.png" alt="Snapshot date picker + CSV export" /></div>

</div>
</div>
</div>

---

<div class="wrap">
<div class="feat">
<div class="copy">

<p class="kicker">Tax &amp; reports</p>

## Filing-ready in your jurisdiction

A real FIFO cost-basis engine — not a CSV you have to clean.

- **US — Form 8949** · per-wallet FIFO, short/long term.
- **DE — Anlage SO §23** · per-person pool, > 1 yr tax-free.
- **Koinly Universal CSV** · also imports into CoinTracker & TurboTax.
- **Honest gaps** — $0-basis and missing-price rows are surfaced; one click pulls the price.

</div>
<div class="shots">

<div class="shot"><img src="screenshots/09-reports.png" alt="ReportsView — jurisdiction + period" /></div>

<div class="row2">
<div class="shot"><img src="screenshots/10-8949.png" alt="8949 / §23 output" /></div>
<div class="shot"><img src="screenshots/11-caveats.png" alt="Caveats — pull prices" /></div>
</div>

</div>
</div>
</div>

---

<!-- _class: settings -->

<div class="wrap">
<div class="feat">
<div class="copy">

<p class="kicker">Settings</p>

## Make the ledger yours

Wallets, names, categories, and the spam filter — all under your control, in one Settings panel.

- **Wallets** — add, sync, or rebuild from chain; colour-ringed labels per wallet.
- **Categories & auto-rules** — category trees, plus rules that mirror assignments by counterparty.
- **Anti-spam blocklist** — flag any mint or symbol; every leg flips to spam, in and out.
- **Address book & backup** — name multi-address contacts; full JSON export / import.

<p class="dim">Your rules, your labels, your data.</p>

</div>
<div class="shots">

<div class="shot"><img src="screenshots/12-settings.png" alt="Settings — wallets, categories, rules, backup" /></div>

</div>
</div>
</div>

---

<!-- _class: settings -->

<div class="wrap">
<div class="feat">
<div class="copy">

<p class="kicker">Security &amp; privacy</p>

## Your labels, encrypted end-to-end

Names are the one truly private thing in a public ledger. Turn on **label encryption** and the people running the server can never read them.

- **Client-side E2EE** — wallet & contact names are encrypted in your browser; the server stores only ciphertext.
- **Your key never leaves the device** — derived from a passphrase via Argon2id; we can't read your labels even if we wanted to.
- **Recovery code** — a one-time backup key, so a forgotten passphrase isn't a dead end.
- **Opt-in & reversible** — off by default, one toggle on, one toggle off.

<p class="dim">On-chain data is public. Who they belong to doesn't have to be.</p>

</div>
<div class="shots">

<div class="shot"><img src="screenshots/13-encryption.png" alt="Label encryption — recovery code screen" /></div>

</div>
</div>
</div>

---

<div class="wrap">

<p class="kicker">Everything in the box</p>

## The full feature set

<div class="grid4">
<div>

<h3>Ledger</h3>
<ul class="tight">
<li>Multi-wallet merged feed</li>
<li>Net-collapse of swaps & flash-loans</li>
<li>SOL &harr; wSOL as one asset</li>
<li>Smart leg classification (30+ types)</li>
<li>Categories + category trees</li>
<li>Auto-category by counterparty</li>
<li>Per-row notes (searchable)</li>
<li>Manual off-chain entries</li>
<li>Persistent filters (wallet/type/date/amount/text)</li>
<li>Explain-transaction dialog</li>
</ul>

<h3>Anti-spam</h3>
<ul class="tight">
<li>Address-poisoning detection</li>
<li>Dust-spray detection</li>
<li>User blocklist (<code>mark_spam_mint</code>)</li>
</ul>

</div>
<div>

<h3>Portfolio</h3>
<ul class="tight">
<li>Holdings anchored to on-chain balance</li>
<li>Value-over-time + net-flow charts</li>
<li>KPI strip · units / USD toggle</li>
<li>Asset concentration</li>
<li>Top counterparties</li>
<li>Native staking accounts</li>
</ul>

<h3>DeFi discovery</h3>
<ul class="tight">
<li>Kamino — lend / vaults / CLMM / farms</li>
<li>Meteora — DLMM / DAMM v2 / m3m3</li>
<li>Jupiter — perps / limit orders / DCA</li>
</ul>

<h3>Snapshots</h3>
<ul class="tight">
<li>Assets on any chosen date</li>
<li>Historical per-asset USD value</li>
<li>CSV export with caveats embedded</li>
</ul>

</div>
<div>

<h3>Tax & reports</h3>
<ul class="tight">
<li>US Form 8949 (per-wallet FIFO)</li>
<li>DE Anlage SO §23 (per-person)</li>
<li>Koinly Universal CSV</li>
<li>FIFO cost-basis engine</li>
<li>$0-basis / missing-price caveats</li>
<li>One-click price backfill</li>
<li>Self-transfer lot migration</li>
<li>Optional wallet column</li>
</ul>

<h3>Identity & access</h3>
<ul class="tight">
<li>Named counterparties (35 protocols)</li>
<li>Helius identity + <code>.sol</code> domains</li>
<li>Address book (multi-address)</li>
<li>Own-wallet colour-ringed labels</li>
<li>Solana SIWS login</li>
<li>Google · GitHub · email auth</li>
</ul>

<h3>Security & privacy</h3>
<ul class="tight">
<li>Client-side label encryption (E2EE)</li>
<li>Argon2id key · passphrase + recovery code</li>
<li>Server stores ciphertext only</li>
<li>Opt-in &amp; reversible</li>
</ul>

</div>
</div>

</div>

---

<!-- _paginate: false -->
<!-- _footer: "" -->

<div class="wrap">

<p class="kicker">Chainbook</p>

## The books you'd keep yourself —<br>now automated.

<br>

<p class="lead">chainbook.me</p>

</div>

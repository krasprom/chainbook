<script setup lang="ts">
// Public content page targeting "export solana transactions csv" queries.
// Static markup on purpose — this is a crawl surface, prerendered at build.
import { RouterLink } from 'vue-router';
import PublicTopbar from '@/components/layout/PublicTopbar.vue';
import AppFooter from '@/components/layout/AppFooter.vue';
import { useJsonLd } from '@/composables/useJsonLd';

useJsonLd({
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'HowTo',
      name: 'How to export Solana transactions to CSV',
      step: [
        { '@type': 'HowToStep', name: 'Create a free Chainbook account', text: 'Sign in with a Solana wallet signature, Google, GitHub or email — no keys, read-only.' },
        { '@type': 'HowToStep', name: 'Add your wallet address', text: 'Paste any Solana address. Chainbook syncs its full on-chain history via the Helius indexer.' },
        { '@type': 'HowToStep', name: 'Let the ledger build', text: 'Transfers are classified, swaps collapsed, spam filtered and every row priced in USD at block time.' },
        { '@type': 'HowToStep', name: 'Export CSV from Reports', text: 'Open Reports and download the bookkeeping CSV, or a per-jurisdiction tax export (US Form 8949, Germany, UK).' },
      ],
    },
    {
      '@type': 'FAQPage',
      mainEntity: [
        { '@type': 'Question', name: 'Is the export free?', acceptedAnswer: { '@type': 'Answer', text: 'Yes. Chainbook is free — add wallets, sync history and export CSV without a paid plan.' } },
        { '@type': 'Question', name: 'How deep does the history go?', acceptedAnswer: { '@type': 'Answer', text: 'Routine sync covers about 5,000 recent transactions; "Force collect all" digs through up to ~500,000 transactions per wallet.' } },
        { '@type': 'Question', name: 'Does Chainbook need my private key?', acceptedAnswer: { '@type': 'Answer', text: 'No. Chainbook is read-only: it only ever reads public on-chain data for the addresses you add and never signs transactions.' } },
        { '@type': 'Question', name: 'What is in the CSV?', acceptedAnswer: { '@type': 'Answer', text: 'One row per transfer: time, type (swap, transfer, stake…), counterparty, token, amount, USD value at block time, category and notes. Tax exports add matched lots and gains.' } },
      ],
    },
  ],
});
</script>

<template>
  <div class="tool-page">
    <PublicTopbar />
    <main>
      <section class="hero">
        <p class="overline mono">FREE · READ-ONLY · MULTI-WALLET</p>
        <h1>Export Solana transactions to&nbsp;CSV</h1>
        <p class="lead">
          A raw explorer dump gives you signatures and lamports. Chainbook
          gives you a ledger: every transfer classified, multi-leg swaps
          collapsed into one row, spam removed, and USD value at the moment
          each transaction happened — then exports it as clean CSV.
        </p>
        <div class="actions">
          <RouterLink to="/register" class="cta">Start free</RouterLink>
          <RouterLink to="/faq" class="cta-ghost">Read the FAQ</RouterLink>
        </div>
      </section>

      <section class="steps">
        <h2>Four steps to a clean CSV</h2>
        <ol>
          <li>
            <h3>Create a free account</h3>
            <p>Sign in with a Solana wallet signature, Google, GitHub or email. No private keys — ever.</p>
          </li>
          <li>
            <h3>Add your wallet address</h3>
            <p>Paste any Solana address — yours or one you track. Multiple wallets merge into one ledger.</p>
          </li>
          <li>
            <h3>Let the ledger build</h3>
            <p>Chainbook syncs the on-chain history, classifies each transfer, collapses swap legs, filters dust spam and prices every row in USD at block time.</p>
          </li>
          <li>
            <h3>Export from Reports</h3>
            <p>Download the bookkeeping CSV for your accountant — or a per-jurisdiction tax export: US Form 8949, Germany (Anlage SO), UK (SA108).</p>
          </li>
        </ol>
      </section>

      <section class="compare">
        <h2>Why not just an explorer export?</h2>
        <div class="rows">
          <div class="row"><span class="mono what">Swap = 3–6 raw legs</span><p>Chainbook nets them into one row: what you gave, what you got, what it was worth.</p></div>
          <div class="row"><span class="mono what">No USD values</span><p>Every row is priced at its block time — not today's price — with stablecoins pinned to $1.00.</p></div>
          <div class="row"><span class="mono what">Spam &amp; dust included</span><p>Address-poisoning dust and scam airdrops are detected and excluded from the books.</p></div>
          <div class="row"><span class="mono what">One wallet at a time</span><p>All your wallets in a single chronological ledger, filterable by wallet, token and counterparty.</p></div>
        </div>
      </section>

      <section class="mini-faq">
        <h2>Questions</h2>
        <dl>
          <dt>Is it free?</dt>
          <dd>Yes — add wallets, sync and export without a paid plan.</dd>
          <dt>How deep does history go?</dt>
          <dd>Routine sync ≈ 5,000 recent transactions; "Force collect all" digs up to ~500,000 per wallet.</dd>
          <dt>Do you need my private key?</dt>
          <dd>No. Read-only, public on-chain data only, no transaction signing.</dd>
          <dt>Need holdings on a specific date instead?</dt>
          <dd>
            <RouterLink to="/tools/solana-wallet-balance-on-date">Snapshot your wallet balance on any date →</RouterLink>
          </dd>
        </dl>
      </section>

      <section class="cta-band">
        <h2>Your CSV is four steps away.</h2>
        <RouterLink to="/register" class="cta cta-invert">Start free</RouterLink>
      </section>
    </main>
    <AppFooter />
  </div>
</template>

<style scoped>
.tool-page { min-height: 100vh; display: flex; flex-direction: column; background: var(--color-bg); }
main { flex: 1; width: 100%; }

.hero { max-width: 760px; margin: 0 auto; padding: 56px 32px 8px; text-align: center; }
.overline { font-size: 11px; letter-spacing: 0.22em; color: var(--color-success); margin-bottom: 18px; }
h1 { font-size: clamp(30px, 5vw, 44px); line-height: 1.1; letter-spacing: -0.02em; margin: 0 0 18px; }
.lead { font-size: 16px; line-height: 1.65; color: var(--color-fg-muted); margin: 0 auto 26px; }
.actions { display: flex; justify-content: center; gap: 12px; }
.cta {
  display: inline-block; font-size: 15px; font-weight: 600;
  color: var(--color-button-fg); background: var(--color-button-bg);
  border-radius: 999px; padding: 12px 28px; text-decoration: none;
}
.cta:hover { background: var(--color-button-bg-hover); }
.cta-ghost {
  display: inline-block; font-size: 15px; font-weight: 600; color: var(--color-fg);
  border: 1px solid var(--color-border-strong); border-radius: 999px;
  padding: 11px 27px; text-decoration: none;
}
.cta-ghost:hover { border-color: var(--color-fg); background: var(--color-bg-elev); }

section h2 { font-size: clamp(22px, 3.2vw, 28px); letter-spacing: -0.02em; text-align: center; margin: 0 0 26px; }

.steps { max-width: 680px; margin: 0 auto; padding: 56px 32px 8px; }
.steps ol { list-style: none; counter-reset: step; margin: 0; padding: 0; }
.steps li {
  counter-increment: step; position: relative; padding: 0 0 26px 56px;
  border-left: 1px solid var(--color-border); margin-left: 18px;
}
.steps li:last-child { border-left-color: transparent; padding-bottom: 0; }
.steps li::before {
  content: counter(step); position: absolute; left: -19px; top: -2px;
  width: 36px; height: 36px; display: grid; place-items: center;
  background: var(--color-bg-elev); border: 1px solid var(--color-border-strong);
  border-radius: 50%; font-family: 'JetBrains Mono', monospace; font-size: 14px; font-weight: 700;
  color: var(--color-success);
}
.steps h3 { font-size: 15.5px; margin: 0 0 6px; letter-spacing: -0.01em; }
.steps p { font-size: 13.5px; line-height: 1.6; color: var(--color-fg-muted); margin: 0; }

.compare { max-width: 680px; margin: 0 auto; padding: 48px 32px 8px; }
.rows { border: 1px solid var(--color-border); border-radius: 12px; overflow: hidden; }
.row { display: grid; grid-template-columns: 200px 1fr; gap: 16px; padding: 16px 20px; background: var(--color-bg-elev); }
.row + .row { border-top: 1px solid var(--color-border); }
.what { font-size: 11px; letter-spacing: 0.04em; color: var(--color-danger); align-self: start; padding-top: 2px; }
.row p { font-size: 13.5px; line-height: 1.55; color: var(--color-fg-muted); margin: 0; }

.mini-faq { max-width: 620px; margin: 0 auto; padding: 48px 32px 8px; }
.mini-faq dl { margin: 0; }
.mini-faq dt { font-size: 14.5px; font-weight: 650; margin: 18px 0 5px; }
.mini-faq dd { font-size: 13.5px; line-height: 1.6; color: var(--color-fg-muted); margin: 0; }
.mini-faq a { color: var(--color-success); font-weight: 600; text-decoration: none; }
.mini-faq a:hover { text-decoration: underline; }

.cta-band {
  max-width: 1080px; margin: 56px auto 72px; padding: 48px 32px;
  text-align: center; background: var(--color-success); border-radius: 16px;
}
.cta-band h2 { color: #fff; margin-bottom: 22px; }
.cta-invert { background: #fff; color: var(--color-success); }
.cta-invert:hover { background: #f0ede4; }

@media (max-width: 720px) {
  .hero { padding: 36px 16px 8px; }
  .steps, .compare, .mini-faq { padding-left: 16px; padding-right: 16px; }
  .row { grid-template-columns: 1fr; gap: 6px; }
  .cta-band { margin: 40px 16px 48px; padding: 36px 20px; }
}
</style>

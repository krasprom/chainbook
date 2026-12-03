<script setup lang="ts">
// Public content page targeting "solana wallet balance on date" /
// "crypto holdings on a specific date" queries — maps to the Snapshots
// feature (services/snapshot.ts). Static markup, prerendered at build.
import { RouterLink } from 'vue-router';
import PublicTopbar from '@/components/layout/PublicTopbar.vue';
import AppFooter from '@/components/layout/AppFooter.vue';
import { useJsonLd } from '@/composables/useJsonLd';

useJsonLd({
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'HowTo',
      name: 'How to find what your Solana wallet held on a specific date',
      step: [
        { '@type': 'HowToStep', name: 'Create a free Chainbook account', text: 'Sign in with a Solana wallet signature, Google, GitHub or email — read-only, no private keys.' },
        { '@type': 'HowToStep', name: 'Add your wallet and sync', text: 'Chainbook pulls the on-chain history and rebuilds the ledger with USD prices at block time.' },
        { '@type': 'HowToStep', name: 'Open Snapshots and pick a date', text: 'The snapshot reconstructs per-token balances at end of that day, anchored to the real on-chain balance.' },
        { '@type': 'HowToStep', name: 'Export as CSV', text: 'Download the snapshot with historical USD values — caveats documented inside the file for your accountant.' },
      ],
    },
    {
      '@type': 'FAQPage',
      mainEntity: [
        { '@type': 'Question', name: 'How is the historical balance calculated?', acceptedAnswer: { '@type': 'Answer', text: 'Chainbook replays the transfer ledger backwards from the current on-chain balance — balance(D) = balance now minus everything received after D plus everything sent after D — so the result stays anchored to reality even if very old history is incomplete.' } },
        { '@type': 'Question', name: 'Are the USD values historical?', acceptedAnswer: { '@type': 'Answer', text: 'Yes. Each token is valued at its price on the snapshot date, with USD stablecoins pinned to $1.00.' } },
        { '@type': 'Question', name: 'Why do I need holdings on a date?', acceptedAnswer: { '@type': 'Answer', text: 'Year-end wealth statements (e.g. Swiss Steuerwert), accountant requests, proof of holdings, or reconciling a portfolio against an exchange statement.' } },
        { '@type': 'Question', name: 'Does it include DeFi positions?', acceptedAnswer: { '@type': 'Answer', text: 'Historical snapshots cover wallet balances (including staked SOL accounts). Live DeFi positions (Kamino, Meteora, Jupiter) are shown on the dashboard for the current moment, not reconstructed historically.' } },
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
        <p class="overline mono">SNAPSHOTS · HISTORICAL USD · CSV</p>
        <h1>What did your Solana wallet hold on any&nbsp;date?</h1>
        <p class="lead">
          Explorers show you the balance now. Chainbook reconstructs what
          every wallet held at the end of any past day — per token, with USD
          values as of that date — and exports it as a statement your
          accountant can file.
        </p>
        <div class="actions">
          <RouterLink to="/register" class="cta">Start free</RouterLink>
          <RouterLink to="/faq" class="cta-ghost">Read the FAQ</RouterLink>
        </div>
      </section>

      <section class="usecases">
        <h2>When you need a date, not a dashboard</h2>
        <div class="grid">
          <article>
            <h3>Year-end statement</h3>
            <p>December 31 holdings with historical USD values — the shape wealth-tax filings (like the Swiss Steuerwert) and accountants expect.</p>
          </article>
          <article>
            <h3>Proof of holdings</h3>
            <p>Show what a wallet held on the day of a grant, a vesting event or an audit request — anchored to on-chain data.</p>
          </article>
          <article>
            <h3>Reconciliation</h3>
            <p>Match a wallet against an exchange statement or a bookkeeping period end without scrolling an explorer by hand.</p>
          </article>
        </div>
      </section>

      <section class="how">
        <h2>How the reconstruction works</h2>
        <p class="how-lead">
          Chainbook replays your transfer ledger <strong>backwards from the
          current on-chain balance</strong>: balance on date D = balance now −
          everything received after D + everything sent after D. Anchoring to
          the live chain means the result stays honest even when very old
          history is deeper than the sync window. Each token is then valued
          at its <strong>price on that date</strong>, stablecoins pinned to
          $1.00, and rows Chainbook couldn't price are flagged for review —
          the caveats travel inside the exported CSV.
        </p>
      </section>

      <section class="mini-faq">
        <h2>Questions</h2>
        <dl>
          <dt>Are USD values historical?</dt>
          <dd>Yes — priced on the snapshot date, not today.</dd>
          <dt>Does it include staked SOL?</dt>
          <dd>Yes, stake accounts are discovered and folded into the SOL balance.</dd>
          <dt>Does it include DeFi positions?</dt>
          <dd>Live DeFi positions (Kamino, Meteora, Jupiter) are shown for the current moment on the dashboard; historical snapshots cover wallet balances.</dd>
          <dt>Need the full transaction list instead?</dt>
          <dd>
            <RouterLink to="/tools/export-solana-transactions-csv">Export your Solana transactions to CSV →</RouterLink>
          </dd>
        </dl>
      </section>

      <section class="cta-band">
        <h2>Pick a date. Get the statement.</h2>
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

.usecases { max-width: 880px; margin: 0 auto; padding: 56px 32px 8px; }
.grid {
  display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1px;
  background: var(--color-border); border: 1px solid var(--color-border);
  border-radius: 12px; overflow: hidden;
}
.grid article { background: var(--color-bg-elev); padding: 24px 22px; }
.grid h3 { font-size: 15px; font-weight: 650; margin: 0 0 8px; letter-spacing: -0.01em; }
.grid p { font-size: 13.5px; line-height: 1.6; color: var(--color-fg-muted); margin: 0; }

.how { max-width: 680px; margin: 0 auto; padding: 48px 32px 8px; }
.how-lead {
  font-size: 14.5px; line-height: 1.75; color: var(--color-fg-muted);
  background: var(--color-bg-elev); border: 1px solid var(--color-border);
  border-radius: 12px; padding: 24px 26px; margin: 0;
}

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
  .usecases, .how, .mini-faq { padding-left: 16px; padding-right: 16px; }
  .grid { grid-template-columns: 1fr; }
  .cta-band { margin: 40px 16px 48px; padding: 36px 20px; }
}
</style>

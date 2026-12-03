<script setup lang="ts">
// Public marketing landing at "/" for anonymous visitors (authed users are
// redirected to /transfers by the router guard). All copy is static markup on
// purpose — this page is the primary crawl surface for search engines, so
// every claim lives in real HTML, not behind data fetching.
import { RouterLink } from 'vue-router';
import PublicTopbar from '@/components/layout/PublicTopbar.vue';
import AppFooter from '@/components/layout/AppFooter.vue';
</script>

<template>
  <div class="landing">
    <PublicTopbar />

    <main>
      <!-- ─── Hero ──────────────────────────────────────────────────────── -->
      <section class="hero">
        <p class="overline mono">SOLANA · LEDGER · SNAPSHOTS · TAXES</p>
        <h1>Personal accounting for your Solana&nbsp;wallets</h1>
        <p class="lead">
          Chainbook turns raw on-chain history into one readable ledger across
          all your wallets — every transfer classified, multi-leg swaps
          collapsed into a single row, spam filtered out, and everything priced
          in USD at block time.
        </p>
        <div class="hero-actions">
          <RouterLink to="/register" class="cta">Start free</RouterLink>
          <RouterLink to="/login" class="cta-ghost">Sign in</RouterLink>
        </div>
        <p class="trust mono">
          Read-only. Chainbook never touches private keys and never signs
          transactions.
        </p>

        <!-- Stylised ledger — the product's core artifact, as crawlable HTML. -->
        <div class="ledger-card" aria-label="Example of the Chainbook ledger">
          <div class="ledger-head mono">
            <span>TIME</span><span>TYPE</span><span>COUNTERPARTY</span>
            <span class="num">AMOUNT</span><span class="num">VALUE</span>
          </div>
          <div class="lrow mono">
            <span>Jul 18 09:41</span><span class="tag">SWAP</span>
            <span>Jupiter v6</span>
            <span class="num">−120 USDC → +0.81 SOL</span>
            <span class="num">$120.00</span>
          </div>
          <div class="lrow note-row mono">
            <span class="note">3 legs collapsed to 1 — rent &amp; routing hidden</span>
          </div>
          <div class="lrow mono">
            <span>Jul 16 22:03</span><span class="tag in">STAKE</span>
            <span>Stake pool</span>
            <span class="num pos">+55.02 JSOL</span>
            <span class="num">$9,214.85</span>
          </div>
          <div class="lrow spam mono">
            <span>Jul 16 22:01</span><span class="tag warn">SPAM</span>
            <span>7xKq…9fDe (lookalike)</span>
            <span class="num">+0.000001 SOL</span>
            <span class="num">filtered</span>
          </div>
          <div class="lrow mono">
            <span>Jul 12 14:27</span><span class="tag out">TRANSFER</span>
            <span>Coinbase</span>
            <span class="num neg">−2,500 USDC</span>
            <span class="num">$2,500.00</span>
          </div>
        </div>
      </section>

      <!-- ─── Features ──────────────────────────────────────────────────── -->
      <section id="features" class="features">
        <h2>Built for people who need their chain history to add up</h2>
        <div class="grid">
          <article>
            <h3>One ledger for every wallet</h3>
            <p>
              Add any number of Solana wallets and read them as a single
              transaction history — filterable by wallet, token, counterparty,
              category and date.
              <RouterLink to="/tools/export-solana-transactions-csv" class="more">Export to CSV →</RouterLink>
            </p>
          </article>
          <article>
            <h3>Swaps collapsed to what changed</h3>
            <p>
              A Jupiter or Raydium swap arrives on-chain as 3–6 transfer legs.
              Chainbook nets them into one row: what you gave, what you got,
              what it was worth.
            </p>
          </article>
          <article>
            <h3>Spam &amp; address-poisoning filtered</h3>
            <p>
              Dust transfers from lookalike addresses are detected and hidden
              automatically, and any scam token can be blocklisted with one
              rule — past and future rows included.
            </p>
          </article>
          <article>
            <h3>USD prices at block time</h3>
            <p>
              Every transfer is valued in USD at the moment it happened, not
              today's price. Stablecoins are pinned to $1.00 so oracle noise
              never pollutes the books.
            </p>
          </article>
          <article>
            <h3>Your balance on any date</h3>
            <p>
              Snapshots reconstruct exactly what each wallet held on a chosen
              date — with historical USD values. Made for year-end statements
              and accountant requests.
              <RouterLink to="/tools/solana-wallet-balance-on-date" class="more">How it works →</RouterLink>
            </p>
          </article>
          <article>
            <h3>DeFi positions, discovered live</h3>
            <p>
              Kamino lending and vaults, Meteora DLMM &amp; DAMM, Jupiter
              perpetuals, limit orders and DCA — read straight from the chain,
              valued alongside your wallet holdings.
            </p>
          </article>
        </div>
      </section>

      <!-- ─── Taxes ─────────────────────────────────────────────────────── -->
      <section id="taxes" class="taxes">
        <h2>Tax-ready exports per jurisdiction</h2>
        <p class="section-lead">
          The same ledger, run through the cost-basis model your tax office
          expects. Export CSV with lots matched, gains split and caveats
          documented in the file itself.
        </p>
        <div class="juris">
          <div class="j">
            <span class="j-name mono">US</span>
            <p>Form 8949 — FIFO per wallet, short-term vs long-term split.</p>
          </div>
          <div class="j">
            <span class="j-name mono">DE</span>
            <p>Anlage SO (§23 EStG) — FIFO per person, one-year exemption.</p>
          </div>
          <div class="j">
            <span class="j-name mono">UK</span>
            <p>SA108 — same-day, 30-day and Section 104 pool matching.</p>
          </div>
          <div class="j">
            <span class="j-name mono">CH</span>
            <p>Year-end wealth valuation (Steuerwert) — on the roadmap.</p>
          </div>
        </div>
        <p class="section-note">
          Not tax advice — a best-effort accounting tool that flags what it
          couldn't price so you review it.
          <RouterLink to="/faq#tax-exports">How each jurisdiction works →</RouterLink>
        </p>
      </section>

      <!-- ─── FAQ teaser ────────────────────────────────────────────────── -->
      <section class="faq-teaser">
        <h2>Common questions</h2>
        <ul>
          <li><RouterLink to="/faq">Why don't I see my older transfers?</RouterLink></li>
          <li><RouterLink to="/faq">How are USD prices sourced — and why is a value sometimes empty?</RouterLink></li>
          <li><RouterLink to="/faq">How do I permanently hide a scam airdrop token?</RouterLink></li>
          <li><RouterLink to="/faq#tax-exports">What's the difference between the four tax jurisdictions?</RouterLink></li>
        </ul>
      </section>

      <!-- ─── Final CTA ─────────────────────────────────────────────────── -->
      <section class="cta-band">
        <h2>Your wallets already wrote the books.<br />Chainbook makes them readable.</h2>
        <RouterLink to="/register" class="cta cta-invert">Start free</RouterLink>
        <p class="cta-note mono">Sign in with a Solana wallet, Google, GitHub or email.</p>
      </section>
    </main>

    <AppFooter />
  </div>
</template>

<style scoped>
.landing {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
  background: var(--color-bg);
}
main {
  flex: 1;
  width: 100%;
}

/* ─── Hero ─── */
.hero {
  max-width: 880px;
  margin: 0 auto;
  padding: 72px 32px 40px;
  text-align: center;
}
.overline {
  font-size: 11px;
  letter-spacing: 0.22em;
  color: var(--color-success);
  margin-bottom: 20px;
}
.hero h1 {
  font-size: clamp(34px, 6vw, 56px);
  line-height: 1.06;
  letter-spacing: -0.025em;
  font-weight: 700;
  margin: 0 0 20px;
}
.lead {
  font-size: 17px;
  line-height: 1.65;
  color: var(--color-fg-muted);
  max-width: 640px;
  margin: 0 auto 28px;
}
.hero-actions {
  display: flex;
  justify-content: center;
  gap: 12px;
  margin-bottom: 14px;
}
.cta {
  display: inline-block;
  font-size: 15px;
  font-weight: 600;
  color: var(--color-button-fg);
  background: var(--color-button-bg);
  border-radius: 999px;
  padding: 12px 28px;
  text-decoration: none;
  transition: background-color 120ms;
}
.cta:hover { background: var(--color-button-bg-hover); }
.cta-ghost {
  display: inline-block;
  font-size: 15px;
  font-weight: 600;
  color: var(--color-fg);
  border: 1px solid var(--color-border-strong);
  border-radius: 999px;
  padding: 11px 27px;
  text-decoration: none;
  transition: border-color 120ms, background-color 120ms;
}
.cta-ghost:hover { border-color: var(--color-fg); background: var(--color-bg-elev); }
.trust {
  font-size: 11px;
  letter-spacing: 0.04em;
  color: var(--color-fg-faint);
  opacity: 0.65;
}

/* ─── Ledger mockup ─── */
.ledger-card {
  margin: 44px auto 0;
  max-width: 760px;
  text-align: left;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 12px;
  box-shadow: var(--shadow-card);
  overflow: hidden;
  font-size: 12px;
}
.ledger-head,
.lrow {
  display: grid;
  grid-template-columns: 100px 84px 1fr 200px 90px;
  gap: 12px;
  align-items: baseline;
  padding: 10px 18px;
}
.ledger-head {
  font-size: 10px;
  letter-spacing: 0.12em;
  color: var(--color-fg-faint);
  opacity: 0.6;
  border-bottom: 1px solid var(--color-border);
  background: var(--color-surface);
}
.lrow { border-bottom: 1px solid color-mix(in srgb, var(--color-border) 55%, transparent); }
.lrow:last-child { border-bottom: none; }
.num { text-align: right; white-space: nowrap; }
.pos { color: var(--color-success); }
.neg { color: var(--color-danger); }
.tag {
  justify-self: start;
  font-size: 10px;
  letter-spacing: 0.08em;
  border: 1px solid var(--color-border-strong);
  border-radius: 4px;
  padding: 1px 6px;
}
.tag.in { border-color: var(--color-success); color: var(--color-success); }
.tag.out { border-color: var(--color-border-strong); }
.tag.warn { border-color: var(--color-warning); color: var(--color-warning); }
.note-row { grid-template-columns: 1fr; padding-top: 0; }
.note {
  font-size: 10px;
  color: var(--color-success);
  background: var(--color-success-soft);
  border-radius: 4px;
  padding: 2px 8px;
  justify-self: start;
  margin-left: 96px;
}
.spam { opacity: 0.45; }

/* ─── Sections ─── */
section h2 {
  font-size: clamp(24px, 3.6vw, 32px);
  letter-spacing: -0.02em;
  line-height: 1.2;
  margin: 0 0 14px;
  text-align: center;
}
.features { max-width: 1080px; margin: 0 auto; padding: 72px 32px 24px; }
.grid {
  margin-top: 36px;
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 1px;
  background: var(--color-border);
  border: 1px solid var(--color-border);
  border-radius: 12px;
  overflow: hidden;
}
.grid article { background: var(--color-bg-elev); padding: 26px 24px; }
.grid h3 { font-size: 15px; font-weight: 650; margin: 0 0 8px; letter-spacing: -0.01em; }
.grid p { font-size: 13.5px; line-height: 1.6; color: var(--color-fg-muted); margin: 0; }
.grid .more { display: inline-block; margin-left: 4px; color: var(--color-success); font-weight: 600; text-decoration: none; }
.grid .more:hover { text-decoration: underline; }

.taxes { max-width: 880px; margin: 0 auto; padding: 64px 32px 24px; }
.section-lead {
  text-align: center;
  font-size: 15px;
  line-height: 1.65;
  color: var(--color-fg-muted);
  max-width: 620px;
  margin: 0 auto 32px;
}
.juris {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 12px;
}
.j {
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 10px;
  padding: 16px;
}
.j-name {
  display: inline-block;
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.08em;
  color: var(--color-success);
  margin-bottom: 8px;
}
.j p { font-size: 12.5px; line-height: 1.55; color: var(--color-fg-muted); margin: 0; }
.section-note {
  text-align: center;
  font-size: 12.5px;
  color: var(--color-fg-faint);
  margin-top: 22px;
}
.section-note a { color: var(--color-success); font-weight: 600; text-decoration: none; }
.section-note a:hover { text-decoration: underline; }

.faq-teaser { max-width: 640px; margin: 0 auto; padding: 56px 32px 24px; }
.faq-teaser ul { list-style: none; margin: 24px 0 0; padding: 0; }
.faq-teaser li { border-bottom: 1px solid var(--color-border); }
.faq-teaser a {
  display: block;
  padding: 13px 4px;
  font-size: 14.5px;
  font-weight: 500;
  color: var(--color-fg);
  text-decoration: none;
}
.faq-teaser a:hover { color: var(--color-success); }

.cta-band {
  max-width: 1080px;
  margin: 56px auto 72px;
  padding: 56px 32px;
  text-align: center;
  background: var(--color-success);
  border-radius: 16px;
}
.cta-band h2 { color: #fff; margin-bottom: 26px; }
.cta-invert { background: #fff; color: var(--color-success); }
.cta-invert:hover { background: #f0ede4; }
.cta-note { margin-top: 14px; font-size: 11px; color: rgba(255, 255, 255, 0.75); letter-spacing: 0.04em; }

/* ─── Mobile ─── */
@media (max-width: 720px) {
  .hero { padding: 44px 16px 32px; }
  .ledger-head, .lrow { grid-template-columns: 74px 64px 1fr 90px; font-size: 11px; gap: 8px; }
  .ledger-head span:nth-child(4), .lrow > .num:nth-last-child(2) { display: none; }
  .lrow.note-row { grid-template-columns: 1fr; }
  .note { margin-left: 0; }
  .grid { grid-template-columns: 1fr; }
  .juris { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .features, .taxes, .faq-teaser { padding-left: 16px; padding-right: 16px; }
  .cta-band { margin: 40px 16px 48px; padding: 40px 20px; }
}
</style>

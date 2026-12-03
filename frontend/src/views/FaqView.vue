<script setup lang="ts">
// FAQ — addresses the non-obvious actions in Chainbook. Pure markup
// (no data fetching), grouped by area. Each Q/A pair is small enough
// to skim; deep-dives live in /docs in the repo. Keep this honest: if
// the answer is "use button X in Settings → Y", say exactly that.
</script>

<template>
  <section class="faq">
    <header class="page-head">
      <h1>FAQ &amp; troubleshooting</h1>
      <p class="lead">
        The short answers to the questions Chainbook users hit most often —
        sync gaps, missing prices, categories, filters, backups, login. If
        something still doesn't add up, the answer below probably points
        you to the right button in Settings.
      </p>
    </header>

    <!-- ─── Syncing wallets ─────────────────────────────────────────────── -->
    <article class="block">
      <h2>Syncing wallets</h2>

      <div class="qa">
        <h3>Why don't I see my older transfers?</h3>
        <p>
          A routine <strong>Sync</strong> only walks back as far as the page
          cap allows (~5,000 transactions). Very active wallets blow past
          that quickly. Open
          <RouterLink to="/configuration">Settings → Wallets</RouterLink>,
          click the <strong>⋮</strong> menu next to the wallet, then
          <strong>Force collect all…</strong> — this digs through up to
          ~500,000 transactions and rebuilds the ledger from scratch.
          For active whales it can take 10–30 minutes.
        </p>
      </div>

      <div class="qa">
        <h3>Sync, Rebuild from chain, Force collect all, Backfill prices — what's the difference?</h3>
        <ul>
          <li>
            <strong>↻ Sync</strong> — incremental. Picks up new transactions
            since the last sync. Fast, safe, runs whenever you add a wallet
            and on demand. Doesn't touch existing rows.
          </li>
          <li>
            <strong>⟳ Rebuild from chain</strong> — destructive. Wipes
            every transfer for that wallet and re-imports them from on-chain
            history with the routine page cap. <em>Notes and category
            assignments on this wallet's transfers are deleted.</em>
            Use it to recover from data corruption.
          </li>
          <li>
            <strong>⟳ Force collect all</strong> — same as Rebuild but with
            a much higher page cap (up to ~500k transfers). Slow.
            Use it when Rebuild still leaves a drift warning because the
            wallet's history is deeper than the routine ceiling.
          </li>
          <li>
            <strong>$ Backfill prices</strong> — non-destructive. Re-asks
            DefiLlama for USD prices on rows that landed without one.
            Only fills empty cells; never overwrites a price that's already
            set. Safe to click any time.
          </li>
        </ul>
      </div>

      <div class="qa">
        <h3>What does "Out of sync by X SOL" mean?</h3>
        <p>
          Chainbook reconstructs your SOL balance from the transfers
          ledger. If that reconstruction differs from the actual on-chain
          balance by more than 0.05 SOL, you'll see a warning chip in
          <RouterLink to="/configuration">Settings → Wallets</RouterLink>.
          The usual cause is missing legs from an old sync. Click
          <strong>Rebuild from chain</strong> in the warning popover —
          or use <strong>Force collect all</strong> if the wallet has very
          deep history.
        </p>
      </div>

      <div class="qa">
        <h3>The sync seems stuck.</h3>
        <p>
          Syncs run one-at-a-time per user (a queue), so the second wallet
          waits while the first is finishing. The SYNCING pill in the
          header shows how many are in flight. If a wallet finishes with
          <strong>SYNC ERROR</strong>, click the pill — it jumps you to
          Settings → Wallets where the row shows the actual error message.
        </p>
      </div>
    </article>

    <!-- ─── USD prices ──────────────────────────────────────────────────── -->
    <article class="block">
      <h2>USD prices</h2>

      <div class="qa">
        <h3>Why is the Value column empty (—) on some rows?</h3>
        <p>
          The price comes from DefiLlama. For very fresh transactions
          (last few hours) and low-liquidity LSTs (JSOL, niche
          stake-pool tokens), DefiLlama sometimes doesn't have a datapoint
          when we sync. Open
          <RouterLink to="/configuration">Settings → Wallets</RouterLink>
          and click <strong>$ Backfill prices</strong> on the row — it
          re-asks DefiLlama for every NULL price for that wallet. Each
          routine sync also re-tries the last 30 days automatically.
        </p>
      </div>

      <div class="qa">
        <h3>A SWAP shows $0.0000 — why?</h3>
        <p>
          A SWAP's value is borrowed from the leg that has a price
          (e.g. SOL → USDC = $value of USDC leg). When <em>both</em>
          legs are non-stable mints DefiLlama hasn't priced (typical for
          LST-to-LST trades on fresh blocks), Chainbook has nothing to
          borrow from and falls back to zero. <strong>Backfill prices</strong>
          usually fixes this after the indexer catches up.
        </p>
      </div>

      <div class="qa">
        <h3>My USDC transfer shows $0.99, not $1.00.</h3>
        <p>
          Stablecoins are pinned to $1.00 in Chainbook (USDC, USDT, PYUSD,
          DAI, USDS, USDH, USDG). If a legacy row still shows the drifted
          oracle price, run <strong>Backfill prices</strong> — it re-pins
          those rows to $1.00.
        </p>
      </div>
    </article>

    <!-- ─── Categories ──────────────────────────────────────────────────── -->
    <article class="block">
      <h2>Categories</h2>

      <div class="qa">
        <h3>How do I auto-categorize every transfer from one counterparty?</h3>
        <p>
          Open
          <RouterLink to="/configuration">Settings → Address Book</RouterLink>,
          click <strong>Edit</strong> on the contact, pick a category in
          the <strong>Default category</strong> dropdown, click Save.
          Every transfer where this contact is the counterparty — past
          and future — gets that category assigned automatically.
        </p>
      </div>

      <div class="qa">
        <h3>I changed the contact's default category but old transfers still show the old one.</h3>
        <p>
          Switching the category triggers a re-mirror — the previous
          category is removed from matching rows and the new one is
          inserted. If you don't see the change immediately, refresh the
          Transfers page. Manual category assignments (the ones you set by
          clicking the category cell on a row) are <em>not</em> touched —
          those stay regardless of contact-level changes.
        </p>
      </div>

      <div class="qa">
        <h3>How do I categorize many rows at once?</h3>
        <p>
          The fastest way is the contact route above. Otherwise, click the
          "Not assigned" cell on any single row to pick a category from a
          popover — once you assign a category to a counterparty, future
          transfers from the <em>same</em> counterparty automatically
          mirror the last 5 assignments. No bulk-select UI yet.
        </p>
      </div>
    </article>

    <!-- ─── Filters & visibility ─────────────────────────────────────────── -->
    <article class="block">
      <h2>Filters &amp; visibility</h2>

      <div class="qa">
        <h3>What do the HIDE toggles on Transfers actually hide?</h3>
        <ul>
          <li>
            <strong>Spoofing</strong> — incoming dust transfers from
            addresses that look like (lookalike of) one of your real
            counterparties. Anti-phishing heuristic.
          </li>
          <li>
            <strong>Blocked</strong> — addresses you've explicitly marked
            <em>blocked</em> in the Address Book.
          </li>
          <li>
            <strong>Fees</strong> — the ~0.000005 SOL transaction fee row
            on every transaction. Real movement, but visually noisy.
          </li>
          <li>
            <strong>Swaps</strong> — symmetric SWAP pairs (both legs have
            USD value &gt; $1). Asymmetric SWAPs (e.g. 55 JSOL in +
            ~0.002 SOL rent out) stay visible because they're economically
            deposits, not balanced trades.
          </li>
          <li>
            <strong>System</strong> — protocol housekeeping dust:
            stake-account rent (~0.00228 SOL), ATA rent (~0.00204 SOL),
            wSOL sync. Real movement, never material.
          </li>
        </ul>
      </div>

      <div class="qa">
        <h3>I want to permanently hide one token (scam airdrop).</h3>
        <p>
          Go to
          <RouterLink to="/configuration">Settings → Rules</RouterLink> →
          enable <strong>Mark spam mint</strong>, paste the token's mint
          address (or its symbol) into the corresponding list, save.
          Every existing row using that mint flips to <em>spam</em>, and
          future transfers are flagged on insert. The HIDE → Spoofing
          toggle hides them.
        </p>
      </div>

      <div class="qa">
        <h3>My SWAP doesn't show up.</h3>
        <p>
          The default Transfers view hides symmetric SWAPs (both legs
          priced &gt; $1). Untick the <strong>HIDE → Swaps</strong>
          toggle to see them. If a SWAP is asymmetric (one leg priced,
          other near-zero), it stays visible by default.
        </p>
      </div>
    </article>

    <!-- ─── Backups ─────────────────────────────────────────────────────── -->
    <article class="block">
      <h2>Backups</h2>

      <div class="qa">
        <h3>I restored a backup and all my transfers disappeared.</h3>
        <p>
          Backups in Chainbook are <strong>settings-only</strong> —
          wallets, contacts, rules, categories, notes. The transfer ledger
          itself isn't bundled (it would balloon the file and become stale
          the second you closed your phone). After restore, open
          <RouterLink to="/configuration">Settings → Wallets</RouterLink>
          and click <strong>↻ Sync all (N)</strong> to refetch the ledger
          from chain.
        </p>
      </div>
    </article>

    <!-- ─── Sign-in ─────────────────────────────────────────────────────── -->
    <article class="block">
      <h2>Sign-in</h2>

      <div class="qa">
        <h3>Can I use both my Solana wallet and email login?</h3>
        <p>
          Yes. Multiple identities (wallet, Google, GitHub, email+password)
          can be linked to the same account. They're auto-linked by email
          when the email matches; otherwise contact support to link.
        </p>
      </div>

      <div class="qa">
        <h3>I lost my Solana wallet — can I still get in?</h3>
        <p>
          If your account is linked to an email (Google, GitHub, or
          email+password), use that. If your only identity was the
          wallet, the account can't be recovered — Chainbook never
          touches your private key, so we have nothing to reset.
        </p>
      </div>
    </article>

    <!-- ─── DeFi positions ──────────────────────────────────────────────── -->
    <article class="block">
      <h2>DeFi positions</h2>

      <div class="qa">
        <h3>I have positions in Kamino / Meteora / Jupiter, but I don't see them.</h3>
        <p>
          The <RouterLink to="/dashboard">Dashboards → DeFi</RouterLink>
          tab discovers positions live (no DB cache). Each protocol is
          queried independently with an 8-second timeout, so an upstream
          rate-limit on one (e.g. Kamino) doesn't sink the whole tab.
          If a card stays empty, refresh after a minute or check the
          protocol's own frontend.
        </p>
      </div>

      <div class="qa">
        <h3>Why is the Portfolio tab slower than the others?</h3>
        <p>
          Portfolio enriches every held mint with a fresh DefiLlama price,
          a logo, and a Jupiter "verified" flag, and folds wSOL +
          stake-account SOL into the native SOL row. First load can take
          a few seconds; subsequent reloads in the same session hit
          in-memory caches.
        </p>
      </div>
    </article>

    <!-- ─── Troubleshooting playbook ─────────────────────────────────── -->
    <article class="block playbook">
      <h2>Troubleshooting playbook</h2>
      <p class="playbook-lead">
        When something looks wrong and the cause isn't obvious, work
        through these steps in order — most issues resolve before step 4.
      </p>

      <ol class="steps">
        <li>
          <strong>Hard-refresh the page.</strong>
          Hit <kbd>Cmd</kbd>/<kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>R</kbd>.
          Chainbook deploys multiple times a day; an open tab can still
          point at stale JS chunks. The hard refresh forces the browser
          to grab the current build.
        </li>

        <li>
          <strong>Click ↻ Sync on the affected wallet.</strong>
          Picks up anything new since last sync. Cheap, safe, fast. If
          the wallet shows <em>SYNC ERROR</em>, hover the chip — the
          message names the upstream culprit (transaction history provider
          rate-limited, RPC timeout, …) so you know whether to retry or wait.
        </li>

        <li>
          <strong>Click $ Backfill prices.</strong>
          Re-asks DefiLlama for every row with a missing USD value on
          that wallet. Fixes empty Value column and SWAP $0.0000. Won't
          touch rows that already have a price.
        </li>

        <li>
          <strong>Rebuild from chain.</strong>
          Wipes that wallet's transfers and re-imports from chain. Fixes
          drift warnings and dedup-key bugs from old builds. Notes and
          category assignments on this wallet are lost — but every
          contact-level rule re-applies on the next sync, so labels
          and default-category mappings come back automatically.
        </li>

        <li>
          <strong>Force collect all.</strong>
          Same as Rebuild but with deeper history (~500k tx, several
          minutes to half an hour). Use it when Rebuild still leaves
          drift — the wallet is older than the routine page cap.
        </li>

        <li>
          <strong>Sign out and back in.</strong>
          Resets every in-memory store (wallets list, sync poller,
          category cache, dashboard filters, onboarding flag) without
          touching server-side data. Use it if the UI looks
          internally inconsistent (e.g. the Wallets dropdown disagrees
          with what Settings shows).
        </li>

        <li>
          <strong>Clear local UI state.</strong>
          Open DevTools → Application → Local Storage → delete the
          <code>chainbook.*</code> keys (filters, dashboard tab,
          dismissed-onboarding flag). Your wallets, transfers, contacts,
          and categories live in Postgres — none of them are in
          localStorage. After clearing, reload and sign in again.
        </li>

        <li>
          <strong>Try a different browser.</strong>
          Wallet extensions and aggressive ad-blockers occasionally break
          the Solana Wallet Standard discovery flow or rate-limit
          DefiLlama calls. A clean Chromium profile is the quickest A/B
          test.
        </li>

        <li>
          <strong>Open DevTools → Console / Network.</strong>
          Red errors in Console or 5xx responses in Network usually point
          straight at the broken endpoint. Screenshot those and share
          when reporting.
        </li>
      </ol>

      <p class="playbook-footnote">
        None of these steps touch on-chain assets or your wallet
        private key. Chainbook is read-only against Solana and never
        signs transactions.
      </p>
    </article>

    <!-- ─── Tax exports & jurisdictions ─────────────────────────────────── -->
    <article class="block" id="tax-exports">
      <h2>Tax exports &amp; jurisdictions</h2>

      <div class="qa">
        <h3>What's the difference between the four jurisdictions?</h3>
        <p>
          Capital-gains rules differ by country in <em>how</em> they match a
          sale against the lots you bought, and <em>whether</em> the gain is
          even taxable. Chainbook runs the right cost-basis model per
          jurisdiction; all four read the same ledger. Amounts are exported
          in USD with a note to convert to your filing currency at the
          official rate — Chainbook doesn't do the FX for you yet.
        </p>
      </div>

      <div class="qa">
        <h3>United States — Form 8949 (FIFO)</h3>
        <p>
          <strong>First-in, first-out</strong>: a sale consumes your oldest
          lots first. Pooled <em>per wallet</em> — each wallet is its own
          inventory. Gains are split <strong>short-term</strong> (held ≤ 1
          year, Box I) vs <strong>long-term</strong> (held &gt; 1 year, Box
          L) since the holding period changes the tax rate.
        </p>
      </div>

      <div class="qa">
        <h3>Germany — Anlage SO (§23 EStG, FIFO)</h3>
        <p>
          <strong>FIFO</strong>, but pooled <em>per person</em> — all your
          tracked wallets share one inventory. The headline rule is the
          one-year line: a lot held <strong>longer than a year is
          steuerfrei</strong> (tax-free) and excluded from the taxable total.
          Lots sold within a year are private-sale income.
        </p>
      </div>

      <div class="qa">
        <h3>United Kingdom — SA108 (Section 104 pooling)</h3>
        <p>
          Not FIFO. HMRC matches a disposal in a strict order:
          <strong>same-day</strong> acquisitions first, then anything
          re-bought within <strong>30 days</strong> (the "bed &amp;
          breakfasting" anti-avoidance rule), and only the remainder against
          the <strong>Section 104 pool</strong> — a single running
          <em>average</em> cost per asset across all your wallets. There's no
          short/long split; UK CGT is a flat rate.
        </p>
      </div>

      <div class="qa">
        <h3>Switzerland — wealth valuation (coming soon)</h3>
        <p>
          Different in kind: for a private investor, capital
          <em>gains</em> are <strong>not taxed</strong> at all. What the tax
          office wants is a <strong>year-end wealth valuation</strong>
          (Steuerwert) — what your holdings were worth on 31 December — not a
          gains report. That export is still on the roadmap; the option shows
          as "coming soon" for now.
        </p>
      </div>

      <div class="qa">
        <h3>Is this tax advice?</h3>
        <p>
          No. Chainbook is a best-effort accounting tool, not a tax advisor.
          It flags rows it couldn't price or assign a cost basis so you can
          review them, but the numbers still need a look — and the filing —
          from you or your accountant. See the
          <RouterLink to="/reports">Reports</RouterLink> page to generate an
          export.
        </p>
      </div>
    </article>

    <!-- ─── Label encryption ────────────────────────────────────────────── -->
    <article class="block" id="label-encryption">
      <h2>Label encryption</h2>

      <div class="qa">
        <h3>What gets encrypted?</h3>
        <p>
          Only your <strong>wallet and contact labels</strong> — the names
          you give them. Addresses, amounts, dates, and categories stay
          readable (addresses are public on-chain anyway). Turn it on under
          <RouterLink to="/configuration">Settings → Backup</RouterLink>.
        </p>
      </div>

      <div class="qa">
        <h3>Who can read my labels?</h3>
        <p>
          Only you, in your browser, after unlocking. The server stores only
          ciphertext — the operator or anyone with the database cannot read
          your labels.
        </p>
      </div>

      <div class="qa">
        <h3>How does it work?</h3>
        <p>
          A random key encrypts your labels. That key is itself locked by
          your passphrase and a backup recovery code (using strong Argon2id
          password-hashing). The key never leaves your browser — the server
          never sees it.
        </p>
      </div>

      <div class="qa">
        <h3>What if I forget my passphrase?</h3>
        <p>
          Use your <strong>recovery code</strong> — it's shown once when you
          turn encryption on, so save it somewhere safe. If you lose
          <em>both</em> the passphrase and the recovery code, your labels
          can't be recovered, not even by us. That's the trade-off of real
          end-to-end encryption.
        </p>
      </div>

      <div class="qa">
        <h3>What is NOT protected?</h3>
        <p>
          Anyone with access to your unlocked browser or device sees the
          decrypted labels. This protects against the server side — not
          against someone using your computer or malware on it. Addresses
          and amounts are never encrypted.
        </p>
      </div>

      <div class="qa">
        <h3>Does it break search?</h3>
        <p>
          While unlocked, label search and sort happen in your browser. Until
          you unlock on a new device (or after you log out), labels show as
          <code>🔒 &lt;address&gt;</code>.
        </p>
      </div>

      <div class="qa">
        <h3>Does my backup stay encrypted?</h3>
        <p>
          Yes. An encrypted account's settings backup contains only
          ciphertext, and restoring it keeps your keys so you can still
          decrypt your labels.
        </p>
      </div>
    </article>

    <!-- ─── Activity Log ───────────────────────────────────────────────────── -->
    <article class="block" id="activity-log">
      <h2>Activity Log</h2>

      <div class="qa">
        <h3>What does the Activity Log show?</h3>
        <p>
          Recent events on your wallets: sync runs (started, completed, any
          errors), price-data lookups, DeFi position checks, and any warnings
          the system emitted along the way. The log is per-user and covers only
          your own activity.
        </p>
      </div>

      <div class="qa">
        <h3>Where do I find it?</h3>
        <p>
          Open <RouterLink to="/configuration?tab=logs">Settings → Activity Log</RouterLink>.
          You can filter by severity level (Info / Warning / Error) or search
          by message text. Entries are shown newest-first.
        </p>
      </div>

      <div class="qa">
        <h3>How do I share the log when reporting a problem?</h3>
        <p>
          Use the <strong>Copy all</strong> button to paste the filtered log
          into a support message, or <strong>Download .txt</strong> to save a
          file to attach to a ticket. The downloaded file contains one entry
          per line in ISO timestamp format. Messages deliberately name roles
          like "transaction history provider" or "price data provider" rather
          than internal service names.
        </p>
      </div>

      <div class="qa">
        <h3>How long are entries kept?</h3>
        <p>
          The log stores up to 1,000 recent entries per user. Older entries
          are automatically dropped as new ones arrive; only your own entries
          are ever affected.
        </p>
      </div>
    </article>

    <p class="closing">
      Still stuck? Open an issue on
      <a href="https://github.com/krasprom/chainbook/issues" target="_blank" rel="noopener noreferrer">GitHub</a>
      with the wallet address and a screenshot.
    </p>
  </section>
</template>

<style scoped>
.faq {
  display: grid;
  gap: 22px;
  max-width: 880px;
}
.page-head h1 {
  margin: 0 0 6px;
  font-size: 26px;
  letter-spacing: -0.01em;
}
.page-head .lead {
  margin: 0;
  font-size: 13.5px;
  color: var(--color-fg-muted);
  line-height: 1.55;
}
.block {
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 12px;
  padding: 18px 22px 20px;
  display: grid;
  gap: 14px;
}
.block > h2 {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--color-fg-muted);
  border-bottom: 1px solid var(--color-border);
  padding-bottom: 8px;
}
.qa {
  display: grid;
  gap: 4px;
}
.qa h3 {
  margin: 0;
  font-size: 13.5px;
  font-weight: 600;
  color: var(--color-fg);
  line-height: 1.4;
}
.qa p,
.qa ul {
  margin: 0;
  font-size: 13px;
  line-height: 1.55;
  color: var(--color-fg);
}
.qa ul {
  padding-left: 18px;
  display: grid;
  gap: 4px;
}
.qa strong {
  font-weight: 600;
}
.qa a {
  color: var(--color-accent);
  text-decoration: none;
  border-bottom: 1px dotted color-mix(in srgb, var(--color-accent) 50%, transparent);
}
.qa a:hover {
  border-bottom-style: solid;
}
.closing {
  margin: 4px 0 0;
  font-size: 12.5px;
  color: var(--color-fg-muted);
  text-align: center;
}
.closing a {
  color: var(--color-fg-muted);
  font-weight: 600;
  text-decoration: none;
  border-bottom: 1px dotted color-mix(in srgb, var(--color-fg-muted) 50%, transparent);
}
.closing a:hover { color: var(--color-accent); border-bottom-color: var(--color-accent); }

.playbook .playbook-lead {
  margin: 0 0 4px;
  font-size: 13px;
  color: var(--color-fg-muted);
  line-height: 1.55;
}
.steps {
  margin: 0;
  padding-left: 22px;
  display: grid;
  gap: 10px;
  counter-reset: step;
}
.steps li {
  font-size: 13px;
  line-height: 1.55;
  color: var(--color-fg);
}
.steps li strong { font-weight: 600; }
.steps li em { font-style: normal; color: var(--color-fg-muted); }
.steps kbd {
  display: inline-block;
  padding: 0 5px;
  border: 1px solid var(--color-border);
  border-radius: 3px;
  background: var(--color-bg);
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11px;
  color: var(--color-fg-muted);
  line-height: 1.7;
}
.steps code {
  font-family: var(--font-mono, ui-monospace, monospace);
  font-size: 11.5px;
  padding: 1px 5px;
  border-radius: 3px;
  background: var(--color-surface);
  color: var(--color-fg);
}
.playbook-footnote {
  margin: 0;
  padding: 8px 12px;
  border-radius: 8px;
  background: var(--color-surface);
  font-size: 12px;
  line-height: 1.5;
  color: var(--color-fg-muted);
}
</style>

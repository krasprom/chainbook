<script setup lang="ts">
import { ref, computed, watch, onMounted } from 'vue';
import { api, ApiHttpError } from '@/api/client';
import SegmentedToggle from '@/components/common/SegmentedToggle.vue';
import InfoTip from '@/components/common/InfoTip.vue';
import CaveatDetailTable from '@/components/reports/CaveatDetailTable.vue';
import { useReportFilters } from '@/composables/useReportFilters';
import { useGainsExport } from '@/composables/useGainsExport';
import { usePriceBackfill, type PriceTarget, type PullAllResult } from '@/composables/usePriceBackfill';

interface Caveat { kind: string; message: string; txHash?: string; date?: string; mint?: string; symbol?: string | null; amount?: string; resolvable?: boolean }
interface Bucket { count: number; resolvableCount?: number; sample: Caveat[]; targets?: PriceTarget[] }

// Jurisdiction + Download now live in the shared ReportFilterBar (Bookkeeping
// tab only); this card just reads `format` to build its caveat probe.
const { format, untrackedOut, untrackedIn, disclosure, buildQuery: buildExportQuery, loadJurisdictions } = useGainsExport();
const { activeQuery, resolvedBump, bumpResolved } = useReportFilters();

// Server returns full counts + a capped per-bucket sample (not every row).
const zeroBasis = ref<Bucket>({ count: 0, sample: [] });
const missingProceeds = ref<Bucket>({ count: 0, sample: [] });

// Per-block "Pull all": backfill EVERY price-resolvable row in the bucket (the
// full server-side target list, not just the loaded sample), so the button
// count matches the headline. Writes transfers.price_usd → bump to re-probe.
const { pullingAll, pullProgress, pullStatus, pullAll, cancelPullAll } = usePriceBackfill();
// Both blocks share one pull pool, so track WHICH bucket is pulling — only that
// block shows Pulling…/Cancel; the other's button is simply disabled meanwhile.
const pullingKey = ref<'zb' | 'mp' | null>(null);
// Outcome of the last completed pull per bucket. "fixable" only means the token
// has a symbol — it does NOT guarantee DefiLlama has a price. So after a run we
// show the honest "X of N priced" tally; if 0 got priced we hide Pull all (a
// re-press would just return no_price again) until the next probe resets it.
const pullOutcome = ref<{ zb: PullAllResult | null; mp: PullAllResult | null }>({ zb: null, mp: null });
async function pullBucket(key: 'zb' | 'mp', bucket: Bucket): Promise<void> {
  const targets = bucket.targets ?? [];
  if (targets.length === 0) return;
  pullingKey.value = key;
  try {
    pullOutcome.value = { ...pullOutcome.value, [key]: await pullAll([...targets], () => bumpResolved()) };
  } finally {
    pullingKey.value = null;
  }
}
function bucketResolvable(bucket: Bucket): number {
  return bucket.targets?.length ?? 0;
}
// Show Pull all only while there's something to try AND the last run wasn't a
// total miss (priced === 0 && not cancelled → all targets are unpriceable).
function showPull(key: 'zb' | 'mp', bucket: Bucket): boolean {
  if (bucketResolvable(bucket) === 0) return false;
  const o = pullOutcome.value[key];
  return !(o && !o.cancelled && o.priced === 0);
}
// The headline count (um-num) ticks DOWN live as a pull prices rows, instead of
// staying frozen until the debounced re-probe. While the active block is pulling
// we subtract how many its run has priced so far; the next probe reconciles to
// the true server count. `key` matches the bucket so only the pulling block moves.
function liveCount(key: 'zb' | 'mp', bucket: Bucket): number {
  if (pullingKey.value !== key) return bucket.count;
  return Math.max(0, bucket.count - pullProgress.value.priced);
}
function outcomeText(o: PullAllResult): string {
  if (o.priced === 0 && !o.cancelled) return `No DefiLlama price for any of the ${fmt(o.total)} — these tokens aren't priced on-chain.`;
  const tail = o.noPrice > 0 ? ` · ${fmt(o.noPrice)} have no DefiLlama price` : '';
  const cancelled = o.cancelled ? ' (cancelled)' : '';
  return `${fmt(o.priced)} of ${fmt(o.total)} priced${tail}${cancelled}.`;
}
// $0-basis rows have two natures: those just missing a USD price (fixable by a
// price backfill) and history gaps / symbol-less lots (only a deeper re-sync
// fixes those). The server returns the exact fixable count across the whole
// set (not just the sample), so the split is honest.
const zeroBasisFixable = computed(() => zeroBasis.value.resolvableCount ?? 0);
const zeroBasisDeeperSync = computed(() => Math.max(0, zeroBasis.value.count - zeroBasisFixable.value));
// Missing proceeds: fixable = has a symbol (price pullable); the rest are
// symbol-less mints DefiLlama can't price.
const mpFixable = computed(() => missingProceeds.value.resolvableCount ?? 0);
const mpUnpriceable = computed(() => Math.max(0, missingProceeds.value.count - mpFixable.value));
const caveatsLoading = ref(false);
const error = ref<string | null>(null);

const fmt = (n: number) => n.toLocaleString('en-US');

// Explanatory tooltips — what the setting is + what it changes in the output.
const OUT_TIP ='Untracked OUT: a transfer leaving a tracked wallet to an internal address whose receiving side Chainbook can\'t see (only the out-leg is on record). This decides whether it counts as a taxable SALE (Dispose → realizes a gain/loss) or as moving your own funds with no gain (Migrate → the lot just leaves inventory). Affects your realized gains and the remaining cost basis.';
const IN_TIP = 'Untracked IN: a transfer arriving from an internal address with no carried-over cost basis (only the in-leg is on record). This sets the cost basis of the received lot — $0 (Zero basis, conservative) or its market price at receipt (Market value). Affects the capital gain when that lot is later sold.';
const ZEROBASIS_TIP = 'Disposals where we couldn\'t determine a cost basis (a history gap, or an untracked-in lot). They\'re recorded with $0 basis — which MAXIMIZES the taxable gain. Review these and enter the real basis before filing.';
// The base explanation plus the live fixable/deeper-sync split, so the breakdown
// reads in the tooltip instead of taking page space.
const zeroBasisTip = computed(() => {
  let t = ZEROBASIS_TIP;
  if (zeroBasisFixable.value > 0) t += ` ${fmt(zeroBasisFixable.value)} just need a USD price — Pull all backfills them.`;
  if (zeroBasisDeeperSync.value > 0) t += ` ${fmt(zeroBasisDeeperSync.value)} are history gaps — the earlier buy is missing; a deeper wallet re-sync (Force collect all) is needed.`;
  return t;
});
const MISSINGPROCEEDS_TIP = 'Disposals we couldn\'t value in USD (no price found). They are OMITTED from the CSV and listed here so you can pull/enter a price — otherwise the gain for these rows is not reported.';

let probeTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleCaveatProbe(): void {
  if (probeTimer) clearTimeout(probeTimer);
  probeTimer = setTimeout(refreshCaveats, 400);
}

async function refreshCaveats(): Promise<void> {
  caveatsLoading.value = true;
  error.value = null;
  try {
    const res = await api.get<{ zeroBasis: Bucket; missingProceeds: Bucket }>(`/api/reports/export?${buildExportQuery({ caveats: '1' })}`);
    zeroBasis.value = res.zeroBasis;
    missingProceeds.value = res.missingProceeds;
    // Fresh counts → last pull's tally is stale; let Pull all reappear.
    pullOutcome.value = { zb: null, mp: null };
  } catch (err) {
    zeroBasis.value = { count: 0, resolvableCount: 0, sample: [] };
    missingProceeds.value = { count: 0, sample: [] };
    // A disabled/non-FIFO jurisdiction returns 501 — surface it as a
    // friendly "coming soon" instead of a raw error. Any other probe
    // failure stays silent so it never blocks the download attempt.
    error.value = err instanceof ApiHttpError && err.status === 501
      ? 'Coming soon for this jurisdiction.'
      : null;
  } finally {
    caveatsLoading.value = false;
  }
}

// Only jurisdiction + the shared wallet/period drive a re-probe. The Untracked
// IN/OUT toggles are NOT probe deps: OUT only changes migrated_out caveats, and
// switching IN to "Leave basis empty" is the user opting OUT of pricing — no
// point recomputing the whole FIFO + redrawing both tables for it. The counts
// refresh on the next natural probe (jurisdiction / year / wallet change).
watch([format, activeQuery], scheduleCaveatProbe);
// Banner Pull all wrote prices → recompute $0-basis / missing-proceeds.
watch(resolvedBump, scheduleCaveatProbe);

onMounted(async () => {
  await loadJurisdictions();
  await refreshCaveats();
});
</script>

<template>
  <div class="section">
    <h2 class="heading">Capital gains accounting (beta)</h2>

    <p class="note">
      Computes <strong>realized capital gains</strong> with a best-effort cost-basis engine, per jurisdiction.
      It's a gains report (not a transaction list). Amounts are in USD — review the flagged rows before filing.
      Jurisdiction &amp; Download are in the filter bar above.
      <span class="note-disclosure">{{ disclosure }}</span>
      <RouterLink class="note-link" to="/faq#tax-exports">How the four jurisdictions differ →</RouterLink>
    </p>

    <p v-if="error" class="err">{{ error }}</p>

    <div class="results" :aria-busy="caveatsLoading">
      <!-- IN ↔ $0-basis rows -->
      <div class="ut-block" :class="{ busy: caveatsLoading }">
        <div v-if="caveatsLoading" class="block-loader" aria-live="polite">
          <span class="block-spinner" aria-hidden="true"></span>
          <span>Loading untracked transfers in…</span>
        </div>
        <div class="ut-top">
          <div class="ut-head">
            <span class="ut-lbl">Untracked transfers IN <InfoTip :text="IN_TIP" label="Untracked transfers in" /></span>
            <SegmentedToggle
              v-model="untrackedIn"
              :options="[
                { value: 'fmv', label: 'Use market price', title: 'Record cost basis = the asset\'s market price on the receipt date (treats it like a fresh buy). Recommended.' },
                { value: 'zero', label: 'Leave basis empty', title: 'Record $0 cost basis — conservative (maximizes the gain when later sold). The row is flagged so you can fill in the real basis.' },
              ]"
            />
            <p class="ut-desc">A lot arriving from your own wallet with no carried-over basis. This sets how it's valued — at market price on the receipt date, or $0 (which maximizes the gain when you later sell it).</p>
          </div>
          <div class="ut-metric" :class="{ warn: zeroBasis.count > 0 }">
            <span class="um-num">{{ fmt(liveCount('zb', zeroBasis)) }}</span>
            <span class="um-lbl">$0-basis rows <InfoTip :text="zeroBasisTip" label="$0-basis rows" /></span>
            <span v-if="zeroBasis.count > 0" class="um-breakdown">
              <span v-if="zeroBasisFixable > 0" class="bd-fix">{{ fmt(zeroBasisFixable) }} fixable</span>
              <template v-if="zeroBasisDeeperSync > 0">{{ zeroBasisFixable > 0 ? ' · ' : '' }}{{ fmt(zeroBasisDeeperSync) }} history gaps</template>
            </span>
            <div v-if="showPull('zb', zeroBasis)" class="um-pullrow">
              <template v-if="pullingKey === 'zb'">
                <span class="um-pulling">Pulling…</span>
                <button class="um-cancel" type="button" @click="cancelPullAll">Cancel</button>
              </template>
              <button
                v-else
                class="um-pull"
                type="button"
                :disabled="pullingAll"
                @click="pullBucket('zb', zeroBasis)"
              >↓ Pull all ({{ fmt(bucketResolvable(zeroBasis)) }})</button>
            </div>
            <p v-if="pullOutcome.zb && pullingKey !== 'zb'" class="um-outcome">{{ outcomeText(pullOutcome.zb) }}</p>
          </div>
        </div>
        <p v-if="pullStatus" class="um-pullstatus">{{ pullStatus }}</p>
        <CaveatDetailTable v-if="zeroBasis.sample.length > 0" :rows="zeroBasis.sample" :total="zeroBasis.count" @resolved="scheduleCaveatProbe" />
      </div>

      <!-- OUT ↔ Missing proceeds -->
      <div class="ut-block" :class="{ busy: caveatsLoading }">
        <div v-if="caveatsLoading" class="block-loader" aria-live="polite">
          <span class="block-spinner" aria-hidden="true"></span>
          <span>Loading untracked transfers out…</span>
        </div>
        <div class="ut-top">
          <div class="ut-head">
            <span class="ut-lbl">Untracked transfers OUT <InfoTip :text="OUT_TIP" label="Untracked transfers out" /></span>
            <SegmentedToggle
              v-model="untrackedOut"
              :options="[
                { value: 'migrate', label: 'Moving between my wallets', title: 'Not a sale: the lot leaves inventory with NO realized gain (you still own the funds, just elsewhere). Use when the destination is your own untracked wallet.' },
                { value: 'dispose', label: 'A real sale / disposal', title: 'Treat it as a normal taxable SALE at market value — realizes a capital gain/loss. Use when it really left your control.' },
              ]"
            />
            <p class="ut-desc">A lot leaving to your own wallet Chainbook can't see the other side of. Choose whether it's just an internal move (no tax) or a real sale that realizes a gain or loss.</p>
          </div>
          <div class="ut-metric" :class="{ warn: missingProceeds.count > 0 }">
            <span class="um-num">{{ fmt(liveCount('mp', missingProceeds)) }}</span>
            <span class="um-lbl">Missing proceeds <InfoTip :text="MISSINGPROCEEDS_TIP" label="Missing proceeds" /></span>
            <span v-if="missingProceeds.count > 0" class="um-breakdown">
              <span v-if="mpFixable > 0" class="bd-fix">{{ fmt(mpFixable) }} fixable</span>
              <template v-if="mpUnpriceable > 0">{{ mpFixable > 0 ? ' · ' : '' }}{{ fmt(mpUnpriceable) }} unknown token</template>
            </span>
            <div v-if="showPull('mp', missingProceeds)" class="um-pullrow">
              <template v-if="pullingKey === 'mp'">
                <span class="um-pulling">Pulling…</span>
                <button class="um-cancel" type="button" @click="cancelPullAll">Cancel</button>
              </template>
              <button
                v-else
                class="um-pull"
                type="button"
                :disabled="pullingAll"
                @click="pullBucket('mp', missingProceeds)"
              >↓ Pull all ({{ fmt(bucketResolvable(missingProceeds)) }})</button>
            </div>
            <p v-if="pullOutcome.mp && pullingKey !== 'mp'" class="um-outcome">{{ outcomeText(pullOutcome.mp) }}</p>
          </div>
        </div>
        <CaveatDetailTable v-if="missingProceeds.sample.length > 0" :rows="missingProceeds.sample" :total="missingProceeds.count" @resolved="scheduleCaveatProbe" />
      </div>
    </div>
  </div>
</template>

<style scoped>
.section { display: grid; gap: 12px; }
.heading { margin: 0; font-size: 16px; font-weight: 500; letter-spacing: -0.01em; }

.ut-lbl { display: inline-flex; align-items: center; gap: 6px; font-size: 14px; font-weight: 600; color: var(--color-fg); white-space: nowrap; letter-spacing: -0.01em; }

/* Methodology note (Jurisdiction & Download moved up to the filter bar). */
.note {
  margin: 0;
  padding: 12px 16px 14px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 12px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--color-fg-muted);
}
.note strong { color: var(--color-fg); font-weight: 600; }
.note-disclosure { display: block; margin-top: 4px; font-size: 11px; color: var(--color-fg-faint); }
.note-link {
  display: inline-block;
  margin-top: 6px;
  font-size: 11.5px;
  color: var(--color-accent);
  text-decoration: none;
  border-bottom: 1px dotted color-mix(in srgb, var(--color-accent) 50%, transparent);
}
.note-link:hover { border-bottom-style: solid; }

/* Two combined blocks: each pairs an Untracked toggle with the metric it
 * drives + a paginated detail expander. */
.results {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(280px, 1fr));
  gap: 12px;
  position: relative;
}
.ut-block {
  position: relative;
  display: grid;
  gap: 12px;
  padding: 14px 16px;
  background: var(--color-bg-elev);
  border: 1px solid var(--color-border);
  border-radius: 12px;
  align-content: start;
}
/* Top row: toggle group + its description on the left, the count/Pull-all tile
 * on the right. The left column flexes to take the remaining width. */
.ut-top { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
/* justify-items:start so the segmented toggle hugs its content; min-width:0 lets
 * the description wrap instead of forcing the row wider. */
.ut-head { flex: 1; min-width: 0; display: grid; gap: 8px; justify-items: start; }
/* Right-side tile: number, label, then the Pull all button under it. */
.ut-metric {
  display: flex; flex-direction: column;
  align-items: flex-end; gap: 4px;
  text-align: right; flex-shrink: 0;
}
.um-num {
  font-size: 26px;
  font-weight: 600;
  letter-spacing: -0.015em;
  font-variant-numeric: tabular-nums;
  line-height: 1.05;
  color: var(--color-fg);
}
.ut-metric.warn .um-num { color: var(--color-warning); }
.um-lbl {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--color-fg-muted);
  white-space: nowrap;
}
/* Fixable vs history-gap split under the count, so the Pull all (N) number
 * reconciles with the total at a glance. */
.um-breakdown { font-size: 11px; color: var(--color-fg-muted); white-space: nowrap; font-variant-numeric: tabular-nums; }
.bd-fix { color: var(--color-warning); font-weight: 600; }
.um-pull {
  height: var(--control-h); padding: 0 14px;
  border: 1px solid var(--color-warning); border-radius: 8px;
  background: var(--color-warning); color: #fff;
  font-size: 13px; font-weight: 500; cursor: pointer; white-space: nowrap;
}
.um-pull:hover:not(:disabled) { filter: brightness(0.95); }
.um-pull:disabled { opacity: 0.5; cursor: not-allowed; }
.um-pullrow { display: inline-flex; align-items: center; gap: 8px; margin-top: 4px; }
.um-pulling { font-size: 12px; color: var(--color-warning); font-variant-numeric: tabular-nums; white-space: nowrap; }
.um-cancel {
  height: var(--control-h); padding: 0 12px;
  border: 1px solid var(--color-border-strong); border-radius: 8px;
  background: var(--color-bg); color: var(--color-fg); font-size: 12px; cursor: pointer;
}
.um-cancel:hover { border-color: var(--color-danger); color: var(--color-danger); }
.um-pullstatus { margin: 0; font-size: 11px; color: var(--color-fg-muted); line-height: 1.35; }
/* Honest tally after a Pull-all run ("X of N priced · Y have no DefiLlama
 * price"). Right-aligned under the metric, max ~22ch so it wraps neatly. */
.um-outcome { margin: 2px 0 0; max-width: 24ch; font-size: 11px; line-height: 1.35; color: var(--color-fg-muted); text-align: right; }
/* Short toggle description under the segmented control (full breakdown is in the
 * metric's tooltip). */
.ut-desc { margin: 0; font-size: 11px; line-height: 1.45; color: var(--color-fg-muted); justify-self: stretch; }

/* While a block is loading, dim its content and lay a labelled spinner over it
 * ("Loading untracked transfers in/out…") instead of a faceless skeleton. */
.ut-block.busy { min-height: 96px; }
.ut-block.busy > :not(.block-loader) { opacity: 0.25; pointer-events: none; }
.block-loader {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 10px;
  z-index: 2;
  font-size: 13px;
  font-weight: 500;
  color: var(--color-fg-muted);
}
.block-spinner {
  width: 16px; height: 16px;
  border: 2px solid color-mix(in srgb, var(--color-fg-muted) 30%, transparent);
  border-top-color: var(--color-fg-muted);
  border-radius: 50%;
  animation: spin 0.7s linear infinite;
}
@keyframes spin { to { transform: rotate(360deg) } }

.err { margin: 0; font-size: 12px; color: var(--color-danger); }

@media (max-width: 720px) {
  /* Toggle block and count tile stack instead of fighting for one row. */
  .ut-top { flex-direction: column; }
  .ut-metric { align-items: flex-start; text-align: left; }
  .section { grid-template-columns: minmax(0, 1fr); }
  .section > * { min-width: 0; }
}
</style>

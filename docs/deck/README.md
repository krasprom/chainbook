# Chainbook investor deck

Source: [`chainbook-deck.md`](chainbook-deck.md) — Marp slides (Markdown).
Output: `chainbook-deck.pdf`.

Slides: title → **Transfers** → **Portfolio** → **Snapshots** →
**Tax & reports** → **Settings** → **Security & privacy** → recap → closer.

## Rebuild the PDF

```bash
cd docs/deck
# 1. shrink screenshots so the PDF stays small:
pngquant --quality=60-85 --skip-if-larger --ext .png --force screenshots/*.png
# 2. render — Marp already emits a compact PDF (~260 KB):
npx --yes @marp-team/marp-cli@latest chainbook-deck.md --pdf --allow-local-files -o chainbook-deck.pdf
```

**Do NOT post-process the PDF with `gs -sDEVICE=pdfwrite`.** It re-encodes the
indexed (pngquant'd) PNG screenshots into an ICCBased colour space with an
*empty* profile — poppler tolerates it, but **Preview/Acrobat render those
images blank white**. The ~30 KB gs would shave off is not worth blanked
screenshots; the un-gs'd Marp output is correct everywhere.

(Uses headless Chrome under the hood — Chrome/Brave already installed locally.)
Keep screenshots reasonably sized — the PDF embeds them, so heavy PNGs bloat it
(the placeholders are deliberately flat + pngquant'd to stay tiny).

## Screenshots

Each `<div class="shot">…</div>` is a placeholder captioned with the exact
screen to capture and the file it expects. Capture from
**https://chainbook.me**, save into `screenshots/`, then replace the
placeholder block with an image, e.g.:

```md
<img src="screenshots/01-ledger.png" />
```

(keep the surrounding `<div class="shot">` wrapper, or swap it for a plain
`<img>` — the `.shot` frame styles the placeholder; an image fills it.)

| File | Screen to capture |
|---|---|
| `screenshots/01-ledger.png` | TransfersView — clean ledger, a collapsed swap visible, spam hidden |
| `screenshots/02-collapse.png` | A swap row expanded to its legs |
| `screenshots/03-spoof.png` | A `spoof`-tagged poisoned row |
| `screenshots/04-dashboard.png` | DashboardView — KPI strip + holdings chart |
| `screenshots/05-defi.png` | Dashboard DeFi tab — Kamino/Meteora/Jupiter cards |
| `screenshots/06-staking.png` | Native stake accounts in the dashboard |
| `screenshots/07-snapshot.png` | SnapshotView — assets held on a chosen date, per-asset USD |
| `screenshots/08-snapshot-export.png` | Snapshot date picker + CSV export |
| `screenshots/09-reports.png` | ReportsView — jurisdiction + period bar + Download |
| `screenshots/10-8949.png` | A cost-basis output (8949 / §23 rows) |
| `screenshots/11-caveats.png` | The $0-basis / missing-price caveats + Pull price |
| `screenshots/12-settings.png` | Settings — wallets, categories, rules, backup |
| `screenshots/13-encryption.png` | Backup & Security — the label-encryption recovery-code screen |

Tip: macOS `⌘⇧4` for a region grab; capture at 2× (Retina) for crisp print.
After adding images, rebuild the PDF with the command above.

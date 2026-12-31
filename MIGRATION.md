# Migrating Off the Legacy Fork to Compact R2 Storage

This document describes the zero-downtime migration, cutover, rollback, and retirement sequence from the legacy `resplit-currency-api` Cloudflare Pages fork layout (1,471 files / ~53 MB per publish) to the canonical `resplit-fx` compact R2 architecture (`resplit-fx-archive`, 6 compact objects per publish, ~4 KB daily snapshot).

## Why Move Off the Legacy Fork

| Dimension | Legacy Pages Fork (`resplit-currency-api`) | Compact R2 (`resplit-fx` + `resplit-fx-archive`) |
| --- | --- | --- |
| Daily publish output | 1,471 files, ~53.2 MB rendered twice (~106 MB) | 6 objects (~4 KB immutable snapshot + immutable year + CAS manifest + 3 derived aliases) |
| Write consistency | 3 branch deploys + 24 x 5s readback polling, no server CAS | Linearizable Iceberg-style commit: immutable snapshots & `YYYY.<sha16>.json` years (`onlyIf`) -> single ETag CAS manifest -> self-healing aliases |
| Historical backfill | Dated branch only; waits for next day's cron to fold into archive | Atomic single-run range backfill into R2 without moving `latest.json` backward |
| Cross-rate math | 332 precomputed `latest/*` + 332 precomputed `history/30d/*` (44.8 MB) | Edge `computeExactCrossRate` (`to / from`) with 0-ULP IEEE-754 parity |
| Publisher secrets | Account-wide Cloudflare Pages Edit API token | Scoped R2 bucket binding only (`FX_ARCHIVE`) |
| CPU / runtime profile | Requires Workers Paid `cpu_ms: 300000` (~13-15s per build) | <10 ms CPU per daily publish |

## Wire Contract Guarantee

No client wire contract changes during or after migration:

- `GET /quote`, `GET /history`, `GET /coverage`, `GET /cron/fx-canary`, and `GET /health` keep identical JSON keys, precision (binary64 IEEE-754, 0-ULP parity across all 166 x 166 = 27,556 pairs), `Cache-Control` headers, correlation headers, and error codes.
- `archive-years/{year}.json` and `archive-manifest.json` match the exact R2 object keys expected by the Rust Worker prototype (`FX_ARCHIVE`).

## Phase 0: Provision R2 Bucket and Refresh Wrangler Token

1. Confirm Cloudflare R2 is enabled on the target Cloudflare account.
2. Refresh local `wrangler` auth (or create a scoped API token with **Account -> Workers R2 Storage -> Edit**):
   ```bash
   npx wrangler login
   npx wrangler r2 bucket create resplit-fx-archive
   ```
3. Attach a read-only Cloudflare Custom Domain `fx-archive.resplit.app` to `resplit-fx-archive` so independent web mirrors (for example `/api/fx/*` on Vercel) can read compact JSON over HTTPS without depending on the `resplit-fx` Worker.

## Phase 1: Seed R2 From Legacy Pages With 0-ULP Parity Proof

Run a read-only dry run first to verify every archived snapshot and 0-ULP parity across all 166 currencies:

```bash
node scripts/fx-migrate-to-r2.mjs --legacy-base https://resplit-currency-api.pages.dev
```

Stage the verified compact object tree to a temporary directory and upload to R2 in linearizable commit order (immutable `snapshots/*` and `archive-years/YYYY.<sha16>.json` first, `archive-manifest.json` as the atomic commit point, then derived aliases `archive-years/YYYY.json`, `meta.json`, and `latest.json` last). Keep `--remote` on every `wrangler r2 object put` call; Wrangler writes to local simulated R2 storage by default and still reports upload success.

> **Warning:** The initial seed for `resplit-fx-archive` was already completed on 2026-12-21 and the daily compact publisher writes to it (while live `fx.resplit.app` still reads legacy Pages storage). Do not run these commands against that bucket again, because they overwrite `archive-manifest.json`, `latest.json`, and the compact R2 archive; restoring via the [Rollback Plan](#rollback-plan) only works if you saved a copy of the prior `archive-manifest.json` beforehand. For a brand-new empty bucket, set `R2_BUCKET` to that new bucket name and run this block once only after the read-only dry run and with the publisher stopped.

```bash
set -euo pipefail
: "${R2_BUCKET:?set to a new empty bucket}"
[ "$R2_BUCKET" != "resplit-fx-archive" ] || { echo "Refusing to overwrite seeded resplit-fx-archive" >&2; exit 1; }
STAGE=$(mktemp -d)
node scripts/fx-migrate-to-r2.mjs --legacy-base https://resplit-currency-api.pages.dev --out-dir "$STAGE"

for f in "$STAGE"/snapshots/*.json; do
  npx wrangler r2 object put "$R2_BUCKET/snapshots/$(basename "$f")" --remote --file "$f" --content-type "application/json; charset=utf-8" --cache-control "public, max-age=31536000, immutable"
done
for f in "$STAGE"/archive-years/*.*.json; do
  npx wrangler r2 object put "$R2_BUCKET/archive-years/$(basename "$f")" --remote --file "$f" --content-type "application/json; charset=utf-8" --cache-control "public, max-age=31536000, immutable"
done
npx wrangler r2 object put "$R2_BUCKET/archive-manifest.json" --remote --file "$STAGE/archive-manifest.json" --content-type "application/json; charset=utf-8" --cache-control "public, max-age=60, stale-while-revalidate=86400"
for f in "$STAGE"/archive-years/[0-9][0-9][0-9][0-9].json; do
  npx wrangler r2 object put "$R2_BUCKET/archive-years/$(basename "$f")" --remote --file "$f" --content-type "application/json; charset=utf-8" --cache-control "public, max-age=300, stale-while-revalidate=86400"
done
npx wrangler r2 object put "$R2_BUCKET/meta.json" --remote --file "$STAGE/meta.json" --content-type "application/json; charset=utf-8" --cache-control "public, max-age=300, stale-while-revalidate=86400"
npx wrangler r2 object put "$R2_BUCKET/latest.json" --remote --file "$STAGE/latest.json" --content-type "application/json; charset=utf-8" --cache-control "public, max-age=300, stale-while-revalidate=86400"
rm -rf "$STAGE"
```

Verify readback against `https://fx-archive.resplit.app/archive-manifest.json` and `https://fx-archive.resplit.app/latest.json`.

## Phase 2: Dual-Write and Shadow Verification (Zero Risk)

1. Attach `FX_ARCHIVE` (`resplit-fx-archive`) to the monorepo `resplit-fx-publish` Worker with `FX_PUBLISH_TARGET=dual` (or run standalone `resplit-fx-publish-compact` from this repo alongside `resplit-fx-publish`) so both R2 (authoritative compact-v2) and legacy Pages (3rd-tier emergency fallback for older shipped mobile apps) stay current daily.
2. Deploy standalone `resplit-fx-gateway` from this repo on its `workers.dev` shadow URL (no production route change yet, never touching live `resplit-fx` `/ocr/*` routes) bound to `FX_ARCHIVE`.
3. Compare `/quote`, `/history`, and `/coverage` between live `https://fx.resplit.app` and the R2-backed shadow `resplit-fx-gateway` across core and exotic pairs plus historical dates (`0`, `7`, `30`, `180` days ago). Confirm zero rate or status mismatches for 7 consecutive days.

## Phase 3: Cut Over Production Reads to R2

1. Bind `FX_ARCHIVE` (`resplit-fx-archive`) on the production gateway serving `fx.resplit.app` (or route `/quote`, `/history`, `/coverage`, `/cron/fx-canary` specifically to `resplit-fx-gateway` while keeping `/ocr/*` on the existing OCR Worker so FX releases are permanently decoupled from OCR deploys).
2. Update web mirror (`/api/fx/*`) configuration to read compact JSON from `https://fx-archive.resplit.app`.
3. Probe live readback:
   ```bash
   TODAY=$(date -u +%F)
   curl -sS "https://fx.resplit.app/quote?from=USD&to=EUR&date=$TODAY"
   curl -sS "https://fx.resplit.app/coverage?from=USD&to=EUR&anchorDate=$TODAY&days=30"
   ```
   Confirm `resolutionKind: "exact"`, `staleAgainstAnchor: false`, and `quoteMismatchCount: 0`.

## Phase 4: Retire Legacy Pages Fork Safely

Shipped mobile apps try `fx.resplit.app` first and `www.resplit.app/api/fx` second, touching `resplit-currency-api.pages.dev` only as a 3rd-tier emergency fallback when both gateways fail.

1. Ship updated mobile builds that remove direct `resplit-currency-api.pages.dev` and `github.io/resplit-currency-api` emergency URLs.
2. Once legacy Pages request volume drops to negligible levels in Cloudflare Analytics (or minimum supported app version passes the updated build):
   - Switch publisher to `FX_PUBLISH_TARGET=r2` (or let `resplit-fx-publish-compact` from `wrangler.fx-publish.jsonc` become the sole publisher and retire legacy `resplit-fx-publish`) and remove `CLOUDFLARE_PAGES_API_TOKEN`.
   - Delete the `resplit-currency-api` Cloudflare Pages project.
   - Disable GitHub Pages on `firstbitelabsllc/resplit-currency-api` and archive the legacy fork repository.

## Rollback Plan

- **Read gateway rollback (<1 minute):** Unbind `FX_ARCHIVE` (or set `FX_STORAGE_FORMAT=legacy` + `ASSET_BASE_URL=https://resplit-currency-api.pages.dev`) and redeploy or run `wrangler rollback <PREVIOUS_VERSION_ID>`. While Phase 2 dual-write is active, legacy Pages remains up to date.
- **Publisher rollback:** Because every R2 daily snapshot (`snapshots/YYYY-MM-DD.json`) and content-addressed year bundle (`archive-years/YYYY.<sha16>.json`) is immutable and `archive-manifest.json` is the single ETag CAS commit point, a failed or raced publish leaves prior live reads completely unaffected (and a crash after manifest commit still serves exact live reads while self-healing aliases on the next run). To undo an unwanted day in R2, restore the prior `archive-manifest.json` (which still points to the prior immutable `yearKeys`) and refresh derived `latest.json`, `archive-years/YYYY.json`, and `meta.json` from the immutable `snapshots/{priorDate}.json` records.

# Resplit FX

[![CI](https://github.com/firstbitelabsllc/resplit-fx/actions/workflows/ci.yml/badge.svg)](https://github.com/firstbitelabsllc/resplit-fx/actions/workflows/ci.yml)
![Go 1.26](https://img.shields.io/badge/Go-1.26-00ADD8?logo=go&logoColor=white)
![Cloudflare Workers + R2](https://img.shields.io/badge/Cloudflare-Workers%20%2B%20R2-F38020?logo=cloudflare&logoColor=white)
[![OpenAPI 3.1](https://img.shields.io/badge/OpenAPI-3.1-6BA539?logo=openapiinitiative&logoColor=white)](openapi/openapi.yaml)
[![MIT License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Daily foreign-exchange rate publisher and edge-computed Cloudflare Worker gateway covering 166 currencies for [Resplit](https://www.resplit.app).

## Which rate goes on a receipt when Tuesday is missing?

From a clone, run this with Node.js 22.12+ or 24+. No install, account, or network connection is needed.

```sh
node scripts/quote-offline.mjs
```

The example puts Monday and Wednesday fixtures into an in-memory R2 bucket. It asks the same quote function as the Worker for **100 USD in JPY** on all three days.

| Receipt date | Rate used | Rounded JPY | Result |
| --- | --- | ---: | --- |
| Oct 12 | Oct 12 | 15,822 | `exact` |
| Oct 13 | Oct 12 | 15,822 | `prior_day_fallback` |
| Oct 14 | Oct 14 | 15,831 | `exact` |

Tuesday uses the last available earlier rate. Show the user the returned `warning` and `resolvedDate` so they can tell which day was used. These are test rates. Only the display amount is rounded. The example exits nonzero if the dates, warning, or cross-rate disagree with the fixtures.

## Overview

Resplit FX stores **one compact SHA-256-hashed EUR-base snapshot per day (~4 KB/day)** in Cloudflare R2 and computes cross-rates (`to / from`) deterministically at the Worker edge in binary64 IEEE-754 arithmetic. Write credentials stay isolated in the publisher Worker, separate from the public read gateway.

- **Compact R2 canonical data model (`compact-v2`):** Eliminates the legacy 1,471-file / 53 MB precomputed N x N matrix. Each daily publish writes 6 objects using a linearizable commit protocol: immutable `snapshots/YYYY-MM-DD.json` (~4 KB) and content-addressed immutable `archive-years/YYYY.<sha16>.json`, followed by an atomic ETag compare-and-swap (CAS) commit of `archive-manifest.json`, and finally derived aliases (`latest.json`, unversioned `archive-years/YYYY.json`, `meta.json`) with automatic self-heal on retry.
- **Cryptographic integrity and immutability:** Every snapshot carries a deterministic canonical SHA-256 digest (`computeSnapshotSha256`) pinned in `archive-manifest.json` (`latestSha256`, `snapshotDigests`, `yearKeys`, `yearDigests`). Daily snapshots and content-addressed year bundles write with `onlyIf: { etagDoesNotMatch: '*' }` so committed history is immutable and split-brain-free.
- **Multi-source reconciliation and bounded quarantine:** Authoritative `open.er-api.com` EUR rates are cross-checked against `frankfurter.app` (ECB, 96h freshness, >5% disagreement refuses). Bounded non-core anomaly quarantine carries forward up to 3 non-core >2x jumps on day 1 with a warning. From consecutive day 2 the bad currency is left out, the rest publish, and an error alert names it every day; quotes for it answer with the last archived day as `prior_day_fallback`. It returns when the upstream is back within 2x of its last archived rate or a fresh Frankfurter table agrees within 5% (Frankfurter lists only major currencies today, so a real minor revaluation needs a reviewed change). A protected core currency or a fourth bad currency refuses the whole table.
- **Edge-computed Worker gateway with isolate caching:** Serves `/health`, `/quote`, `/history`, `/coverage`, and `/cron/fx-canary` (`s-maxage=3600, stale-while-revalidate=86400`) over R2 `FX_ARCHIVE` (or compact HTTP custom domain) with bounded isolate RAM caching keyed by `yearDigests` and explicit `exact`, `prior_day_fallback`, and `today_fallback` provenance.
- **Atomic multi-date backfill and zero-downtime migration:** `runCompactRangeBackfill` validates and inserts missing historical days (saved upstream or audited recovery dispositions) in one atomic CAS commit without moving `latest.json` backward. `scripts/fx-migrate-to-r2.mjs` migrates legacy Pages archives with 0-ULP bit-exact parity verification.

## Architecture

```mermaid
flowchart LR
  subgraph Sources["Upstream EUR Feeds"]
    ER["open.er-api.com"]
    ECB["frankfurter.app (ECB)"]
  end

  subgraph WritePath["Write Path (Isolated Credentials)"]
    CronPub["Cloudflare Cron Publisher (resplit-fx-publish-compact)"]
    GoPub["Go Quorum Publisher (cmd/fx-publish)"]
  end

  subgraph Storage["Compact Canonical Storage (Cloudflare R2: resplit-fx-archive)"]
    Snaps["snapshots/YYYY-MM-DD.json (~4 KB/day, immutable)"]
    Years["archive-years/YYYY.<sha16>.json (immutable) + YYYY.json alias"]
    Latest["archive-manifest.json (ETag CAS commit) + latest.json (~4 KB)"]
  end

  subgraph ReadPath["Read Path (Public Edge)"]
    Worker["Cloudflare Worker Gateway (resplit-fx-gateway)"]
    Canary["Daily Canary Cron (13:00 UTC)"]
  end

  ER --> CronPub
  ECB --> CronPub
  ER --> GoPub
  ECB --> GoPub

  CronPub -->|"reconcile + quarantine + SHA-256 + ETag CAS"| Snaps
  CronPub --> Years
  CronPub --> Latest
  GoPub -->|"2-of-N quorum, 0.5% tolerance"| Storage

  Storage -->|"R2 binding + isolate cache + edge to/from math"| Worker
  Canary -.->|"/cron/fx-canary"| Worker
```

### Components

1. **Canonical R2/HTTP store and digest chain (`worker/src/fx-store.mjs`):**
   - Narrow `FxArchiveStore` interface with `createR2ArchiveStore`, `createHttpArchiveStore` (`compact` and transition `legacy` formats), bounded isolate RAM cache (`createCachedArchiveStore`), deterministic SHA-256 verification, and `createMemoryR2Bucket` for fast offline tests.
2. **Compact daily publisher and atomic range backfill (`worker/src/fx-publish/`, `wrangler.fx-publish.jsonc`):**
   - Hourly Cloudflare Worker cron (`0 1-23 * * *` UTC) with a 2-read idempotency gate, late-upstream waiting (`waiting_for_upstream`), bounded anomaly quarantine + day-2 withholding, pre-write validation, content-addressed immutable daily/year writes, single-point ETag CAS commit on `archive-manifest.json`, and post-commit alias self-heal.
   - Zero Cloudflare Pages API write tokens required.
3. **Edge-computed Cloudflare Worker gateway (`worker/src/`, `wrangler.jsonc`):**
   - Serves `/health`, `/quote`, `/history`, `/coverage`, and `/cron/fx-canary` with bit-exact IEEE-754 cross-rate division (`scripts/lib/cross-rate.js`), streaming `MAX_FX_JSON_BYTES` caps, correlation IDs (`X-Request-Id` / `X-Resplit-Trace-Id`), and allowlisted telemetry scrubbing.
4. **Multi-source Go quorum publisher (`cmd/fx-publish/`, `internal/fx/`):**
   - Supports both compact EUR-base daily publishing (`PublishCompact`, 3 objects with SHA-256 digest) and legacy per-currency publishing (`PublishLatest`), 2-of-N quorum reconciliation (`QuorumTolerance = 0.005`), and `*fx.PartialPublishError` fault reporting.

## API Contract

Full OpenAPI 3.1 contract: [openapi/openapi.yaml](openapi/openapi.yaml).
Zero-downtime migration and fork retirement runbook: [MIGRATION.md](MIGRATION.md).

| Endpoint | Purpose |
| --- | --- |
| `GET /health` | Liveness probe with service release metadata |
| `GET /quote?from={CCY}&to={CCY}&date={YYYY-MM-DD}` | Single pair quote with `exact`, `prior_day_fallback`, or `today_fallback` provenance |
| `GET /history?from={CCY}&to={CCY}&start={YYYY-MM-DD}&end={YYYY-MM-DD}` | Date-range rate series with gap and coverage reporting |
| `GET /coverage?from={CCY}&to={CCY}&anchorDate={YYYY-MM-DD}&days={N}` | Quote/history reconciliation, freshness status, and coverage mismatch signals |
| `GET /cron/fx-canary` | Authenticated canary probe over production pairs and anchor windows |

## Repository Layout

| Path | Responsibility |
| --- | --- |
| `worker/src/fx-store.mjs` | R2/HTTP `FxArchiveStore`, SHA-256 digest verification, ETag CAS, and isolate RAM cache |
| `worker/src/fx-contract.mjs` | Canonical `/quote` and `/history` edge cross-rate engine |
| `worker/src/fx-publish/` | Compact R2 daily publisher, reconciliation, anomaly quarantine, and atomic range backfill |
| `worker/src/` | Public Cloudflare Worker gateway, diagnostics, canary, and telemetry guards |
| `scripts/` | Legacy-to-R2 migrator (`fx-migrate-to-r2.mjs`), compact backfill CLI, and audited recovery builder |
| `cmd/fx-publish/`, `internal/fx/` | Go 2-of-N quorum publisher (`PublishCompact` + `PublishLatest`) and fault tests |
| `openapi/openapi.yaml` | Canonical OpenAPI 3.1 specification |
| `tests/` | Offline Node test suite including 27,556-pair 0-ULP parity and 47-case oracle verification |

## Local Development and Verification

### Go (quorum, compact SHA-256 publish, cross-rate parity, fault injection)

```bash
go vet ./...
go test -race -count=1 ./...
```

### Node.js (Worker routes, R2 CAS publisher, 0-ULP parity, fault table)

```bash
npm ci
npm test
```

### Run the gateway locally

Use Node.js 22. The gateway reads from R2, and a new local R2 bucket is empty,
so run the publisher once to fill it. Everything stays in `.wrangler/` on your
machine; no Cloudflare account is needed.

```bash
npm ci
npx wrangler dev -c wrangler.fx-publish.jsonc --port 8792
```

In a second terminal, trigger one publish, then stop the publisher with Ctrl+C:

```bash
curl http://127.0.0.1:8792/cdn-cgi/local/scheduled
```

Start the gateway:

```bash
npx wrangler dev --port 8791
```

Then ask it for a rate from the second terminal:

```bash
curl "http://127.0.0.1:8791/quote?from=USD&to=EUR&date=$(date -u +%F)"
```

The local archive holds only the day you published, so earlier dates return that
day's rate marked `today_fallback`. A `502` with `FX archive manifest unavailable`
means nothing has been published locally yet.

### Dry-Run Migration Check Against a Legacy Archive

```bash
node scripts/fx-migrate-to-r2.mjs --legacy-base https://resplit-currency-api.pages.dev
```

## License

Released under the [MIT License](LICENSE).

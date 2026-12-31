# Resplit FX

[![CI](https://github.com/firstbitelabsllc/resplit-fx/actions/workflows/ci.yml/badge.svg)](https://github.com/firstbitelabsllc/resplit-fx/actions/workflows/ci.yml)
![Go 1.26](https://img.shields.io/badge/Go-1.26-00ADD8?logo=go&logoColor=white)
![Cloudflare Workers + R2](https://img.shields.io/badge/Cloudflare-Workers%20%2B%20R2-F38020?logo=cloudflare&logoColor=white)
[![OpenAPI 3.1](https://img.shields.io/badge/OpenAPI-3.1-6BA539?logo=openapiinitiative&logoColor=white)](openapi/openapi.yaml)
[![MIT License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Daily foreign-exchange rate publisher and edge-computed Cloudflare Worker gateway covering 166 currencies for [Resplit](https://www.resplit.app).

## Overview

Resplit FX stores **one compact SHA-256-hashed EUR-base snapshot per day (~4 KB/day)** in Cloudflare R2 and computes cross-rates (`to / from`) deterministically at the Worker edge in binary64 IEEE-754 arithmetic. Write credentials stay isolated in the publisher Worker, separate from the public read gateway.

- **Compact R2 canonical data model (`compact-v2`):** Eliminates the legacy 1,471-file / 53 MB precomputed N x N matrix. Each daily publish writes 6 objects using a linearizable commit protocol: immutable `snapshots/YYYY-MM-DD.json` (~4 KB) and content-addressed immutable `archive-years/YYYY.<sha16>.json`, followed by an atomic ETag compare-and-swap (CAS) commit of `archive-manifest.json`, and finally derived aliases (`latest.json`, unversioned `archive-years/YYYY.json`, `meta.json`) with automatic self-heal on retry.
- **Cryptographic integrity and immutability:** Every snapshot carries a deterministic canonical SHA-256 digest (`computeSnapshotSha256`) pinned in `archive-manifest.json` (`latestSha256`, `snapshotDigests`, `yearKeys`, `yearDigests`). Daily snapshots and content-addressed year bundles write with `onlyIf: { etagDoesNotMatch: '*' }` so committed history is immutable and split-brain-free.
- **Frankfurter v2 blended primary source and safety guards:** Authoritative `api.frankfurter.dev/v2/rates` blended EUR rates cover all 47 app picker currencies (`EUR` fixed at `1.0`), never requesting or publishing per-provider figures (`expand=providers`) and never falling back to `open.er-api.com`. A missing, zero, negative, non-finite, or >2x jumping picker currency stops publishing for the day and raises the existing Sentry alarm. Old archive days are immutable; each new day carries `publishedSource` and `upstreamDate` with zero date relabelling. Optional `er-api` comparison is private-only (never published).
- **Edge-computed Worker gateway with isolate caching:** Serves `/health`, `/quote`, `/history`, `/coverage`, and `/cron/fx-canary` (`s-maxage=3600, stale-while-revalidate=86400`) over the private R2 `FX_ARCHIVE` binding with bounded isolate RAM caching keyed by `yearDigests` and explicit `exact`, `prior_day_fallback`, and `today_fallback` provenance.
- **Atomic multi-date backfill and zero-downtime migration:** `runCompactRangeBackfill` validates and inserts missing historical days (saved upstream or audited recovery dispositions) in one atomic CAS commit without moving `latest.json` backward. `scripts/fx-migrate-to-r2.mjs` migrates legacy Pages archives with 0-ULP bit-exact parity verification.

## Architecture

```mermaid
flowchart LR
  subgraph Sources["Upstream EUR Feed"]
    FF["api.frankfurter.dev/v2 (blended)"]
  end

  subgraph WritePath["Write Path (Isolated Credentials)"]
    CronPub["Cloudflare Cron Publisher (resplit-fx-publish-compact)"]
    GoPub["Go Publisher (cmd/fx-publish)"]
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

  FF --> CronPub
  FF --> GoPub

  CronPub -->|"validate 47 picker + SHA-256 + ETag CAS"| Snaps
  CronPub --> Years
  CronPub --> Latest
  GoPub -->|"blended validation + compact SHA-256"| Storage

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

### Dry-Run Migration Check Against a Legacy Archive

```bash
node scripts/fx-migrate-to-r2.mjs --legacy-base https://resplit-currency-api.pages.dev
```

## License

Released under the [MIT License](LICENSE).

### Upstream rate data terms

Daily publishing uses [Frankfurter v2](https://api.frankfurter.dev/v2/rates) blended rates (never `expand=providers` or per-provider bank feeds, and never `open.er-api.com`). Per [frankfurter.dev/license](https://frankfurter.dev/license/) (checked 2026-12-31), Frankfurter software is MIT-licensed, blended rates are Frankfurter's own calculation provided as-is without warranty, and underlying central-bank provider terms still apply where published. Optional attribution: `Exchange rates: Frankfurter (frankfurter.dev)`. Obtaining contractual commercial redistribution rights or warranty requires a separate paid licensed FX provider decision.

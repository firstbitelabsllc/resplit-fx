# Resplit FX

[![CI](https://github.com/firstbitelabsllc/resplit-fx/actions/workflows/ci.yml/badge.svg)](https://github.com/firstbitelabsllc/resplit-fx/actions/workflows/ci.yml)
![Go 1.26](https://img.shields.io/badge/Go-1.26-00ADD8?logo=go&logoColor=white)
![Cloudflare Workers + Pages](https://img.shields.io/badge/Cloudflare-Workers%20%2B%20Pages-F38020?logo=cloudflare&logoColor=white)
[![OpenAPI 3.1](https://img.shields.io/badge/OpenAPI-3.1-6BA539?logo=openapiinitiative&logoColor=white)](openapi/openapi.yaml)
[![MIT License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Daily foreign-exchange rate publisher and static-first Cloudflare Worker gateway covering 166 currencies for [Resplit](https://www.resplit.app).

## Overview

Resplit FX separates **write-path rate reconciliation** from **read-path edge serving** so upstream provider outages cannot poison live quotes and publishing credentials never sit in the public read Worker.

- **2-of-N multi-source quorum:** Fetches EUR-base rates from independent providers (`open.er-api.com`, `frankfurter.app` ECB), enforces a `96h` freshness window and coverage gate, and accepts each currency only when agreeing providers sit within `0.5%` tolerance (`QuorumTolerance = 0.005`).
- **Atomic manifest publishing:** Pre-marshals every per-currency JSON file before writing, commits `meta.json` strictly last so readers never see partial state, and returns a structured `*fx.PartialPublishError` on mid-publish write failures.
- **Credential-isolated publishers:** Publishing runs in a dedicated Go Cloud Run Job (`cmd/fx-publish`) and hourly Cloudflare Cron Worker (`resplit-fx-publish`), keeping GCS and Cloudflare Pages write credentials isolated from public reads.
- **Static-first Cloudflare Worker gateway:** Serves `/health`, `/quote`, `/history`, `/coverage`, and `/cron/fx-canary` over precomputed static JSON (`s-maxage=3600, stale-while-revalidate=86400`) with explicit `exact`, `prior_day_fallback`, and `today_fallback` provenance.
- **Bounded and observable by default:** Enforces streaming JSON size caps (`MAX_FX_JSON_BYTES`), bounded upstream timeouts, correlation IDs (`X-Request-Id` / `X-Resplit-Trace-Id`), allowlisted telemetry scrubbing, OpenTelemetry tracing/metrics in Go, and daily `13:00 UTC` canary checks.

## Architecture

```mermaid
flowchart LR
  subgraph Sources["Upstream EUR Feeds"]
    ER["open.er-api.com"]
    ECB["frankfurter.app (ECB)"]
  end

  subgraph WritePath["Write Path (Isolated Credentials)"]
    GoPub["Go Quorum Publisher (cmd/fx-publish)"]
    CronPub["Cloudflare Cron Publisher (resplit-fx-publish)"]
  end

  subgraph Storage["Precomputed Static JSON"]
    GCS["GCS + Cloud CDN (meta.json last)"]
    Pages["Cloudflare Pages (~1,470 JSON files)"]
  end

  subgraph ReadPath["Read Path (Public Edge)"]
    Worker["Cloudflare Worker Gateway (resplit-fx)"]
    Canary["Daily Canary Cron (13:00 UTC)"]
  end

  ER --> GoPub
  ECB --> GoPub
  ER --> CronPub
  ECB --> CronPub

  GoPub -->|"2-of-N quorum, 0.5% tolerance"| GCS
  CronPub -->|"Hourly 01-23 UTC, validated"| Pages

  Pages -->|"Static JSON, SWR 24h"| Worker
  Canary -.->|"/cron/fx-canary"| Worker
```

### Components

1. **Multi-source Go quorum and atomic publisher (`cmd/fx-publish/`, `internal/fx/`):**
   - Fetches EUR-base rates from independent upstream providers (`sources.go`), filters stale or undated snapshots before quorum admission, and computes per-currency medians over agreeing clusters within `0.5%` (`quorum.go`).
   - Pre-marshals all per-currency JSON artifacts before writing, commits `meta.json` strictly last, and returns `*fx.PartialPublishError` on mid-publish write failures (`publish.go`).
2. **Cloudflare Cron static publisher (`worker/src/fx-publish/`, `wrangler.fx-publish.jsonc`):**
   - Hourly Cloudflare Worker cron (`0 1-23 * * *` UTC) with an idempotency gate that reconciles daily snapshots, generates ~1,470 static JSON artifacts (`latest/{ccy}.json`, `history/30d/{ccy}.json`, `meta.json`, `archive-manifest.json`, `archive-years/{year}.json`), runs pre-publish validation, and uploads to Cloudflare Pages.
   - Byte-for-byte parity tested against the local `currscript.js` generator (`tests/fx-publish.test.js`).
   - Deployed as an isolated Worker (`resplit-fx-publish`) so Pages write credentials never live in the public read Worker.
3. **Static-first Cloudflare Worker gateway (`worker/src/`, `wrangler.jsonc`):**
   - Thin read layer serving canonical `/health`, `/quote`, `/history`, `/coverage`, and `/cron/fx-canary` endpoints over precomputed static JSON (`s-maxage=3600, stale-while-revalidate=86400`).
   - Enforces streaming JSON size caps (`MAX_FX_JSON_BYTES`), bounded upstream fetch timeouts, prior-day/today fallback semantics, correlation IDs (`X-Request-Id` / `X-Resplit-Trace-Id`), and allowlisted telemetry scrubbing.

## API Contract

Full OpenAPI 3.1 contract: [openapi/openapi.yaml](openapi/openapi.yaml).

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
| `cmd/fx-publish/` | Cloud Run Job entrypoint for the Go quorum publisher |
| `internal/fx/` | Provider adapters, 2-of-N quorum reconciliation, cross-rate math, atomic publishing, and fault injection tests |
| `internal/httpx/`, `internal/obs/` | Shared HTTP correlation helpers and OpenTelemetry exporters |
| `worker/src/fx-publish/` | Hourly Cloudflare Cron publisher, validation, and Pages uploader |
| `worker/src/` | Public Cloudflare Worker gateway, diagnostics, canary, and telemetry guards |
| `openapi/openapi.yaml` | Canonical OpenAPI 3.1 specification |
| `tests/` | Node test suite covering byte-equal publish parity, rate gaps, stress, guards, and canary checks |

## Local Development and Verification

### Go (quorum, cross-rate math, atomic publish fault injection)

```bash
go vet ./...
go test -race -count=1 ./...
```

### Node.js (Cloudflare Workers, byte-equal publisher parity, rate gaps, stress and canary guards)

```bash
npm ci
npm test
```

## Lineage and License

Released under the [MIT License](LICENSE). `country.json` retains ISO currency and country seed metadata originally released under CC0 1.0 Universal by `fawazahmed0/exchange-api`.

# Resplit FX

Daily foreign-exchange rate publisher and static-first Cloudflare Worker gateway covering 166 currencies for [Resplit](https://www.resplit.app).

## Architecture

Resplit FX separates **write-path rate reconciliation** from **read-path serving** so transient upstream outages cannot poison live quotes and credentials stay isolated from public reads:

1. **Multi-source Go quorum & atomic publisher (`cmd/fx-publish/`, `internal/fx/`):**
   - Fetches EUR-base rates from independent upstream providers (`sources.go`), filters out stale or undated snapshots before quorum admission, and requires a 2-of-N agreement within a 0.5% tolerance (`quorum.go`).
   - Pre-marshals all per-currency JSON artifacts before writing anything, writes `meta.json` strictly last so readers never observe a half-published manifest, and returns a structured `*fx.PartialPublishError` on mid-publish write failures (`publish.go`).
2. **Cloudflare Cron static publisher (`worker/src/fx-publish/`, `wrangler.fx-publish.jsonc`):**
   - Hourly Cloudflare Worker cron (`0 1-23 * * *` UTC) that reconciles daily snapshots, generates ~1,470 static JSON artifacts (`latest/{ccy}.json`, `history/30d/{ccy}.json`, `meta.json`, `archive-manifest.json`, `archive-years/{year}.json`), runs pre-publish validation, and uploads to Cloudflare Pages.
   - Byte-for-byte parity tested against the local `currscript.js` generator (`tests/fx-publish.test.js`).
   - Isolated in its own Worker (`resplit-fx-publish`) so Pages write credentials never sit in the public read Worker.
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

## Local Development & Verification

### Go (quorum, cross-rate math, atomic publish fault injection)

```bash
go vet ./...
go test -race -count=1 ./...
```

### Node.js (Cloudflare Workers, byte-equal publisher parity, rate gaps, stress & canary guards)

```bash
npm ci
npm test
```

## Lineage & License

Released under the [MIT License](LICENSE). `country.json` retains ISO currency and country seed metadata originally released under CC0 1.0 Universal by `fawazahmed0/exchange-api`.

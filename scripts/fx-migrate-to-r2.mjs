#!/usr/bin/env node
// Deterministic zero-downtime migration from the legacy Cloudflare Pages fork
// layout (`https://resplit-currency-api.pages.dev`) into the canonical compact-v2
// layout (`snapshots/YYYY-MM-DD.json`, content-addressed immutable
// `archive-years/YYYY.<sha16>.json`, `archive-manifest.json` CAS commit, then
// derived aliases `latest.json`, `archive-years/YYYY.json`, and `meta.json`).
//
// Usage:
//   node scripts/fx-migrate-to-r2.mjs [--legacy-base URL] [--out-dir DIR] [--skip-parity]
//
// Without `--out-dir`, runs as a read-only dry-run verifying every snapshot,
// computing all SHA-256 digests, and proving 0-ULP bit-exact parity against
// legacy `latest/usd.json`. With `--out-dir`, writes the exact compact R2 object
// tree to disk (in linearizable upload order: immutable snapshots + immutable year
// bundles -> archive-manifest.json commit -> derived aliases with latest.json last)
// ready for `wrangler r2 object put` or R2 S3 bulk sync.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  createMemoryR2Bucket,
  createR2ArchiveStore,
} from '../worker/src/fx-store.mjs'
import { migrateLegacyPagesToCompactStore } from '../worker/src/fx-publish/compact-publish.mjs'

export function createDirectoryR2Store(outDir) {
  const bucket = createMemoryR2Bucket()
  const inner = createR2ArchiveStore(bucket)
  const writeOrder = []

  function persistKey(key, text) {
    const dest = path.join(outDir, key)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    const tmp = `${dest}.tmp-${process.pid}`
    fs.writeFileSync(tmp, text, 'utf8')
    fs.renameSync(tmp, dest)
    writeOrder.push(key)
  }

  return {
    ...inner,
    writeOrder,
    async putSnapshotImmutable(date, text, sha256) {
      const res = await inner.putSnapshotImmutable(date, text, sha256)
      if (res.written) persistKey(res.key, text)
      return res
    },
    async putYearImmutable(year, text, sha256) {
      const res = await inner.putYearImmutable(year, text, sha256)
      if (res.written) persistKey(res.key, text)
      return res
    },
    async putYear(year, text, sha256, opts) {
      const res = await inner.putYear(year, text, sha256, opts)
      persistKey(res.key, text)
      return res
    },
    async putLatest(text, sha256) {
      const res = await inner.putLatest(text, sha256)
      persistKey(res.key, text)
      return res
    },
    async putMeta(text, sha256) {
      const res = await inner.putMeta(text, sha256)
      persistKey(res.key, text)
      return res
    },
    async commitManifest(text, opts) {
      const res = await inner.commitManifest(text, opts)
      persistKey(res.key, text)
      return res
    },
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      'legacy-base': { type: 'string', default: 'https://resplit-currency-api.pages.dev' },
      'out-dir': { type: 'string' },
      'skip-parity': { type: 'boolean', default: false },
    },
  })

  const dryRun = !values['out-dir']
  const store = dryRun
    ? createR2ArchiveStore(createMemoryR2Bucket())
    : createDirectoryR2Store(path.resolve(values['out-dir']))

  const result = await migrateLegacyPagesToCompactStore({
    legacyBaseUrl: values['legacy-base'],
    store,
    dryRun,
    verifyLegacyLatestParity: !values['skip-parity'],
    log: (message) => console.error(`[FX_MIGRATE] ${message}`),
  })
  console.log(JSON.stringify(result))
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[FX_MIGRATE] failed: ${error.message}`)
    process.exitCode = 1
  })
}

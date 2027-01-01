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
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  createMemoryR2Bucket,
  createR2ArchiveStore,
} from '../worker/src/fx-store.mjs'
import { migrateLegacyPagesToCompactStore } from '../worker/src/fx-publish/compact-publish.mjs'

function resolveSafeOutputPath(outDir, key) {
  if (typeof key !== 'string' || key.length === 0 || key.includes('\0') || key.includes('\\') || key.startsWith('/')) {
    throw new Error(`Invalid R2 output key: ${String(key)}`)
  }
  const segments = key.split('/')
  if (segments.some((seg) => seg.length === 0 || seg === '.' || seg === '..')) {
    throw new Error(`Invalid R2 output key: ${key}`)
  }

  const resolvedOutDir = path.resolve(outDir)
  const resolvedDest = path.resolve(resolvedOutDir, ...segments)
  const rel = path.relative(resolvedOutDir, resolvedDest)
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`R2 output key escapes output directory: ${key}`)
  }
  return { resolvedOutDir, resolvedDest, segments }
}

function assertNoSymlinkSegments(baseDir, segments) {
  let cursor = baseDir
  for (const seg of segments) {
    cursor = path.join(cursor, seg)
    let stat
    try {
      stat = fs.lstatSync(cursor)
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        continue
      }
      throw error
    }
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to write through symlinked path: ${cursor}`)
    }
  }
}

export function createDirectoryR2Store(outDir) {
  const bucket = createMemoryR2Bucket()
  const inner = createR2ArchiveStore(bucket)
  const writeOrder = []

  function persistKey(key, text) {
    const { resolvedOutDir, resolvedDest, segments } = resolveSafeOutputPath(outDir, key)
    fs.mkdirSync(resolvedOutDir, { recursive: true })
    if (fs.lstatSync(resolvedOutDir).isSymbolicLink()) {
      throw new Error(`Refusing to write to symlinked output directory: ${resolvedOutDir}`)
    }
    assertNoSymlinkSegments(resolvedOutDir, segments)

    const parentDir = path.dirname(resolvedDest)
    fs.mkdirSync(parentDir, { recursive: true })

    const realOutDir = fs.realpathSync(resolvedOutDir)
    const realParent = fs.realpathSync(parentDir)
    const parentRel = path.relative(realOutDir, realParent)
    if (parentRel === '..' || parentRel.startsWith(`..${path.sep}`) || path.isAbsolute(parentRel)) {
      throw new Error(`R2 output directory escapes output root: ${key}`)
    }

    const tmp = `${resolvedDest}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
    try {
      fs.writeFileSync(tmp, text, { encoding: 'utf8', flag: 'wx' })
      fs.renameSync(tmp, resolvedDest)
    } catch (error) {
      fs.rmSync(tmp, { force: true })
      throw error
    }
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

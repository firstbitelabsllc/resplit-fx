#!/usr/bin/env node
// Atomic range backfill of missed FX days from saved upstream responses into a
// local compact-v2 archive directory (ready for R2 upload).
//
//   node scripts/fx-backfill.mjs --archive-dir DIR [--record-dir DIR] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--write]
//
// Without `--write`, builds and validates every saved day and writes nothing.
// The record holds <YYYY-MM-DD>/{frankfurter.json,fetched_at} (and optional er-api.json for private comparison only).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createMemoryR2Bucket, createR2ArchiveStore } from '../worker/src/fx-store.mjs'
import { runCompactRangeBackfill } from '../worker/src/fx-publish/compact-publish.mjs'

const DAY_DIR = /^\d{4}-\d{2}-\d{2}$/

export function readSavedDays(recordDir, { from = null, to = null } = {}) {
  return fs.readdirSync(recordDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && DAY_DIR.test(entry.name))
    .map((entry) => entry.name)
    .filter((date) => (from === null || date >= from) && (to === null || date <= to))
    .sort()
    .map((date) => {
      const dir = path.join(recordDir, date)
      const read = (name, { required = true } = {}) => {
        const file = path.join(dir, name)
        if (!fs.existsSync(file)) {
          if (required) throw new Error(`${date}: saved record has no ${name}`)
          return null
        }
        return fs.readFileSync(file, 'utf8')
      }
      const fetchedAt = read('fetched_at').trim()
      const generatedAt = new Date(fetchedAt)
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(fetchedAt) || Number.isNaN(generatedAt.getTime())) {
        throw new Error(`${date}: fetched_at is not an ISO UTC timestamp`)
      }
      if (fetchedAt.slice(0, 10) < date) throw new Error(`${date}: fetched_at ${fetchedAt} is before the day it names`)
      return {
        kind: 'saved_upstream',
        date,
        generatedAt,
        frankfurterText: read('frankfurter.json'),
        erApiText: read('er-api.json', { required: false }),
      }
    })
}

function loadLocalCompactStore(archiveDir, { write = false } = {}) {
  const initial = {}
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.name.endsWith('.json')) {
        const rel = path.relative(archiveDir, full).split(path.sep).join('/')
        initial[rel] = fs.readFileSync(full, 'utf8')
      }
    }
  }
  walk(archiveDir)

  const bucket = createMemoryR2Bucket(initial)
  const store = createR2ArchiveStore(bucket)
  if (!write) return store

  const persist = (key, text) => {
    const dest = path.join(archiveDir, key)
    fs.mkdirSync(path.dirname(dest), { recursive: true })
    const tmp = `${dest}.tmp-${process.pid}`
    fs.writeFileSync(tmp, text, 'utf8')
    fs.renameSync(tmp, dest)
  }

  return {
    ...store,
    async putSnapshotImmutable(date, text, sha256) {
      const res = await store.putSnapshotImmutable(date, text, sha256)
      if (res.written) persist(res.key, text)
      return res
    },
    async putYearImmutable(year, text, sha256) {
      const res = await store.putYearImmutable(year, text, sha256)
      if (res.written) persist(res.key, text)
      return res
    },
    async putYear(year, text, sha256, opts) {
      const res = await store.putYear(year, text, sha256, opts)
      persist(res.key, text)
      return res
    },
    async putLatest(text, sha256) {
      const res = await store.putLatest(text, sha256)
      persist(res.key, text)
      return res
    },
    async putMeta(text, sha256) {
      const res = await store.putMeta(text, sha256)
      persist(res.key, text)
      return res
    },
    async commitManifest(text, opts) {
      const res = await store.commitManifest(text, opts)
      persist(res.key, text)
      return res
    },
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      'archive-dir': { type: 'string' },
      'record-dir': { type: 'string', default: path.join(os.homedir(), '.local/share/resplit-fx-record') },
      from: { type: 'string' },
      to: { type: 'string' },
      write: { type: 'boolean', default: false },
    },
  })
  if (!values['archive-dir']) {
    throw new Error('--archive-dir is required (path to compact-v2 archive directory)')
  }
  const days = readSavedDays(values['record-dir'], { from: values.from ?? null, to: values.to ?? null })
  if (days.length === 0) throw new Error(`No saved days in ${values['record-dir']}`)

  const store = loadLocalCompactStore(path.resolve(values['archive-dir']), { write: values.write })
  const result = await runCompactRangeBackfill({
    days,
    store,
    dryRun: !values.write,
    capture: async ({ signal, error }) => console.error(`[FX_BACKFILL] ${signal}${error ? `: ${error.message}` : ''}`),
    log: (message) => console.error(`[FX_BACKFILL] ${message}`),
    warn: (message) => console.error(`[FX_BACKFILL] warn: ${message}`),
  })
  console.log(JSON.stringify(result))
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[FX_BACKFILL] failed: ${error.message}`)
    process.exitCode = 1
  })
}

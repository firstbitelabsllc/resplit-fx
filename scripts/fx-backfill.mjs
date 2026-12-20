#!/usr/bin/env node
// Rebuild missed FX days from saved upstream responses.
//
//   node scripts/fx-backfill.mjs [--record-dir DIR] [--from YYYY-MM-DD] [--to YYYY-MM-DD]
//   node scripts/fx-backfill.mjs --publish --secrets-file FILE [...]
//
// Without --publish it builds and validates every day and writes nothing.
// --publish refuses within 15 minutes of each daily publish cron, read from
// wrangler.fx-publish.jsonc (the cron's own config).
// The record holds <YYYY-MM-DD>/{er-api.json,frankfurter.json,fetched_at}.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { readPublishCronSlots, runBackfill } from '../worker/src/fx-publish/backfill.mjs'
import { createPagesClient } from '../worker/src/fx-publish/pages-upload.mjs'

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const DAY_DIR = /^\d{4}-\d{2}-\d{2}$/

export function readSavedDays(recordDir, { from = null, to = null } = {}) {
  return fs.readdirSync(recordDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && DAY_DIR.test(entry.name))
    .map((entry) => entry.name)
    .filter((date) => (from === null || date >= from) && (to === null || date <= to))
    .sort()
    .map((date) => {
      const dir = path.join(recordDir, date)
      const read = (name) => {
        const file = path.join(dir, name)
        if (!fs.existsSync(file)) throw new Error(`${date}: saved record has no ${name}`)
        return fs.readFileSync(file, 'utf8')
      }
      const fetchedAt = read('fetched_at').trim()
      const generatedAt = new Date(fetchedAt)
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(fetchedAt) || Number.isNaN(generatedAt.getTime())) {
        throw new Error(`${date}: fetched_at is not an ISO UTC timestamp`)
      }
      if (fetchedAt.slice(0, 10) < date) throw new Error(`${date}: fetched_at ${fetchedAt} is before the day it names`)
      return { date, generatedAt, erApiText: read('er-api.json'), frankfurterText: read('frankfurter.json') }
    })
}

// KEY=VALUE lines, the format of the runbook's deploy secrets file. Values are
// returned to the caller only; nothing here prints them.
export function readSecretsFile(file) {
  const values = {}
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/)
    if (match) values[match[1]] = match[2]
  }
  return values
}

async function main() {
  const { values } = parseArgs({
    options: {
      'record-dir': { type: 'string', default: path.join(os.homedir(), '.local/share/resplit-fx-record') },
      from: { type: 'string' },
      to: { type: 'string' },
      publish: { type: 'boolean', default: false },
      'secrets-file': { type: 'string' },
      'asset-base-url': { type: 'string', default: 'https://resplit-currency-api.pages.dev' },
      'project-name': { type: 'string', default: 'resplit-currency-api' }
    }
  })
  const days = readSavedDays(values['record-dir'], { from: values.from ?? null, to: values.to ?? null })
  if (days.length === 0) throw new Error(`No saved days in ${values['record-dir']}`)

  let createPages = () => { throw new Error('dry run must not create a Pages client') }
  if (values.publish) {
    if (!values['secrets-file']) throw new Error('--publish needs --secrets-file (CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_PAGES_API_TOKEN)')
    const secrets = readSecretsFile(values['secrets-file'])
    createPages = () => createPagesClient({
      accountId: secrets.CLOUDFLARE_ACCOUNT_ID,
      apiToken: secrets.CLOUDFLARE_PAGES_API_TOKEN,
      projectName: values['project-name']
    })
  }

  const results = await runBackfill({
    days,
    publishSlots: readPublishCronSlots(fs.readFileSync(path.join(ROOT, 'wrangler.fx-publish.jsonc'), 'utf8')),
    createPages,
    assetBaseUrl: values['asset-base-url'],
    countryJsonText: fs.readFileSync(path.join(ROOT, 'country.json'), 'utf8'),
    skeletonPackage: JSON.parse(fs.readFileSync(path.join(ROOT, 'skeleton-package.json'), 'utf8')),
    dryRun: !values.publish,
    capture: async ({ signal, error }) => console.error(`[FX_BACKFILL] ${signal}${error ? `: ${error.message}` : ''}`),
    log: (message) => console.error(`[FX_BACKFILL] ${message}`),
    warn: (message) => console.error(`[FX_BACKFILL] warn: ${message}`)
  })
  for (const result of results) console.log(JSON.stringify(result))
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`[FX_BACKFILL] failed: ${error.message}`)
    process.exitCode = 1
  })
}

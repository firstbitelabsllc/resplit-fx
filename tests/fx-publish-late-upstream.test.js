// Fault-table tests driving `createHandler().scheduled(...)` and `.fetch(...)`
// against the compact R2 publisher with injected fetch, clock, and Sentry double.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const PUBLISH_FIXTURES = path.join(__dirname, 'fixtures', 'fx-publish')
const PARITY_SNAPSHOTS_DIR = path.join(__dirname, 'fixtures', 'parity', 'snapshots')
const PUBLISH_DATE = '2026-11-11'
const PRIOR_DATE = '2026-11-10'
const TOMORROW_DATE = '2026-11-12'
const ER_API_URL = 'https://open.er-api.com/v6/latest/EUR'
const FRANKFURTER_URL = 'https://api.frankfurter.app/latest?base=EUR'
const CRON_EXPR = '0 1-23 * * *'

const ER_API_TEXT = fs.readFileSync(path.join(PUBLISH_FIXTURES, `er-api-${PUBLISH_DATE}.json`), 'utf8')
const FRANKFURTER_TEXT = fs.readFileSync(path.join(PUBLISH_FIXTURES, `frankfurter-${PUBLISH_DATE}.json`), 'utf8')
const { normalizeRates } = require('../scripts/lib/sources')

function erApiPayloadFor(date, { mutate } = {}) {
  const data = JSON.parse(ER_API_TEXT)
  data.time_last_update_utc = new Date(`${date}T00:02:32Z`).toUTCString().replace('GMT', '+0000')
  const next = new Date(`${date}T00:31:42Z`)
  next.setUTCDate(next.getUTCDate() + 1)
  data.time_next_update_utc = next.toUTCString().replace('GMT', '+0000')
  if (mutate) mutate(data)
  return JSON.stringify(data)
}

async function seedYesterdayBucket() {
  const { createMemoryR2Bucket, createR2ArchiveStore } = await import('../worker/src/fx-store.mjs')
  const { buildCompactPackage } = await import('../worker/src/fx-publish/compact-publish.mjs')

  const snapshots = fs.readdirSync(PARITY_SNAPSHOTS_DIR)
    .filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name) && name.slice(0, 10) <= PRIOR_DATE)
    .sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(PARITY_SNAPSHOTS_DIR, name), 'utf8')))

  // Fill a complete 30-day trailing window ending at PRIOR_DATE so healthy runs emit zero gap alerts.
  const donor = snapshots.find((s) => s.date === PRIOR_DATE)
  const byDate = new Map(snapshots.map((s) => [s.date, { date: s.date, rates: normalizeRates(s.rates) }]))
  for (let offset = 0; offset < 30; offset += 1) {
    const d = new Date(`${PRIOR_DATE}T00:00:00Z`)
    d.setUTCDate(d.getUTCDate() - offset)
    const iso = d.toISOString().slice(0, 10)
    if (!byDate.has(iso)) {
      byDate.set(iso, { date: iso, rates: normalizeRates(donor.rates) })
    }
  }
  const all = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))
  const pkg = await buildCompactPackage({
    dateToday: PRIOR_DATE,
    latestRates: donor.rates,
    archiveSnapshots: all,
    generatedAt: `${PRIOR_DATE}T01:00:00.000Z`,
  })

  const bucket = createMemoryR2Bucket()
  const store = createR2ArchiveStore(bucket)
  for (const snap of all) {
    const sha = pkg.snapshotDigests[snap.date]
    const body = snap.date === PRIOR_DATE
      ? pkg.snapshotText
      : JSON.stringify({ schemaVersion: 2, date: snap.date, base: 'eur', rates: snap.rates, sha256: sha })
    await store.putSnapshotImmutable(snap.date, body, sha)
  }
  for (const [year, text] of pkg.yearTexts.entries()) {
    await store.putYearImmutable(year, text, pkg.yearDigests[year])
  }
  await store.commitManifest(pkg.manifestText, { expectedEtag: null, sha256: pkg.manifestSha256 })
  await store.putLatest(pkg.latestText, pkg.latestSha256)
  for (const [year, text] of pkg.yearTexts.entries()) {
    await store.putYear(year, text, pkg.yearDigests[year])
  }
  await store.putMeta(pkg.metaText, pkg.metaSha256)
  bucket.putLog.length = 0
  return bucket
}

function makeFakeSentry() {
  const captures = []
  const checkIns = []
  let seq = 0
  return {
    captures,
    checkIns,
    flushResult: true,
    withScope(fn) {
      const scopeState = { level: 'error', tags: {}, contexts: {} }
      this._pending = scopeState
      fn({
        setLevel(v) { scopeState.level = v },
        setTag(k, v) { scopeState.tags[k] = v },
        setContext(k, v) { scopeState.contexts[k] = v },
      })
    },
    captureException(err) {
      captures.push({ ...this._pending, error: err })
    },
    captureMessage(msg) {
      captures.push({ ...this._pending, message: msg })
    },
    captureCheckIn(payload) {
      if (payload.status === 'in_progress') {
        seq += 1
        const id = `chk-${seq}`
        checkIns.push({ ...payload, checkInId: id })
        return id
      }
      checkIns.push(payload)
      return payload.checkInId
    },
    async flush() {
      return this.flushResult
    },
  }
}

function scheduledAt(hourUtc, day = PUBLISH_DATE) {
  return {
    cron: CRON_EXPR,
    scheduledTime: Date.parse(`${day}T${String(hourUtc).padStart(2, '0')}:00:00Z`),
  }
}

test('monitor config and schedule constants match the hourly contract', async () => {
  const monitoring = await import('../worker/src/fx-publish/monitoring.mjs')
  assert.equal(monitoring.UPSTREAM_OVERDUE_HOUR_UTC, 12)
  assert.equal(monitoring.DAY_UNPUBLISHED_HOUR_UTC, 23)
  assert.equal(monitoring.DAILY_PUBLISH_MONITOR_CONFIG.schedule.value, CRON_EXPR)
})

test('fault row 1: table late at 01:00 waits silently with 0 R2 writes, then publishes at 05:00', async () => {
  const bucket = await seedYesterdayBucket()
  const sentry = makeFakeSentry()
  const logs = []
  const routes = {
    [ER_API_URL]: erApiPayloadFor(PRIOR_DATE),
    [FRANKFURTER_URL]: FRANKFURTER_TEXT,
  }
  const { createHandler } = await import('../worker/src/fx-publish/handler.mjs')
  const handler = createHandler({
    fetchImpl: async (url) => new Response(routes[String(url)] || '404', { status: routes[String(url)] ? 200 : 404 }),
    sentrySdk: sentry,
    writeLine: (level, line) => logs.push({ level, line }),
  })
  const env = { FX_ARCHIVE: bucket, SENTRY_DSN: 'https://key@sentry.invalid/1' }

  await handler.scheduled(scheduledAt(1), env)
  assert.equal(bucket.putLog.length, 0)
  assert.equal(sentry.captures.length, 0)
  assert.equal(sentry.checkIns.at(-1).status, 'ok')

  // Upstream lands by 05:00 -> publishes 6 compact objects with manifest linearized at index 2.
  routes[ER_API_URL] = ER_API_TEXT
  await handler.scheduled(scheduledAt(5), env)
  assert.equal(bucket.putLog.length, 6)
  assert.equal(bucket.putLog[2].key, 'archive-manifest.json')
  assert.equal(sentry.captures.length, 0)
  assert.equal(sentry.checkIns.at(-1).status, 'ok')

  // 06:00 run is already_published with 0 R2 writes.
  bucket.putLog.length = 0
  await handler.scheduled(scheduledAt(6), env)
  assert.equal(bucket.putLog.length, 0)
})

test('fault row 2: table never posts pages once at 12:00 (fx_upstream_overdue) and once at 23:00 (fx_day_unpublished)', async () => {
  const bucket = await seedYesterdayBucket()
  const sentry = makeFakeSentry()
  const routes = {
    [ER_API_URL]: erApiPayloadFor(PRIOR_DATE),
    [FRANKFURTER_URL]: FRANKFURTER_TEXT,
  }
  const { createHandler } = await import('../worker/src/fx-publish/handler.mjs')
  const handler = createHandler({
    fetchImpl: async (url) => new Response(routes[String(url)], { status: 200 }),
    sentrySdk: sentry,
    writeLine: () => {},
  })
  const env = { FX_ARCHIVE: bucket, SENTRY_DSN: 'https://key@sentry.invalid/1' }

  await handler.scheduled(scheduledAt(12), env)
  await handler.scheduled(scheduledAt(12), env) // idempotent dedupe!
  assert.equal(sentry.captures.filter((c) => c.tags['monitoring.signal'] === 'fx_upstream_overdue').length, 1)

  await handler.scheduled(scheduledAt(23), env)
  await handler.scheduled(scheduledAt(23), env) // idempotent dedupe!
  assert.equal(sentry.captures.filter((c) => c.tags['monitoring.signal'] === 'fx_day_unpublished').length, 1)
  assert.equal(bucket.putLog.length, 0)
})

test('fault rows 3-5: garbage table, tomorrow-dated table, and >5% Frankfurter disagreement fail closed with 0 R2 writes', async () => {
  const { createHandler } = await import('../worker/src/fx-publish/handler.mjs')

  const cases = [
    { name: 'garbage', er: 'not json', frank: FRANKFURTER_TEXT },
    { name: 'tomorrow', er: erApiPayloadFor(TOMORROW_DATE), frank: FRANKFURTER_TEXT },
    {
      name: 'disagreement',
      er: ER_API_TEXT,
      frank: JSON.stringify({
        ...JSON.parse(FRANKFURTER_TEXT),
        rates: { ...JSON.parse(FRANKFURTER_TEXT).rates, USD: JSON.parse(FRANKFURTER_TEXT).rates.USD * 1.15 },
      }),
    },
  ]

  for (const tc of cases) {
    const bucket = await seedYesterdayBucket()
    const sentry = makeFakeSentry()
    const handler = createHandler({
      fetchImpl: async (url) => new Response(String(url) === ER_API_URL ? tc.er : tc.frank, { status: 200 }),
      sentrySdk: sentry,
      writeLine: () => {},
    })
    await assert.rejects(
      () => handler.scheduled(scheduledAt(2), { FX_ARCHIVE: bucket, SENTRY_DSN: 'https://key@sentry.invalid/1' }),
      `${tc.name} must reject`
    )
    assert.equal(bucket.putLog.length, 0, `${tc.name} must write 0 R2 objects`)
    assert.equal(sentry.checkIns.at(-1).status, 'error', `${tc.name} must check in error`)
    assert.ok(sentry.captures.length >= 1, `${tc.name} must capture to Sentry`)
  }
})

test('manual POST /run enforces constant-time bearer auth, supports dryRun, and never leaks secrets', async () => {
  const bucket = await seedYesterdayBucket()
  const logs = []
  const secret = 'super-secret-trigger-value-do-not-log'
  const { createHandler } = await import('../worker/src/fx-publish/handler.mjs')
  const handler = createHandler({
    fetchImpl: async (url) => new Response(String(url) === ER_API_URL ? ER_API_TEXT : FRANKFURTER_TEXT, { status: 200 }),
    writeLine: (_lvl, line) => logs.push(line),
    clock: () => new Date(`${PUBLISH_DATE}T02:00:00Z`),
  })

  // Missing secret or wrong token -> 404.
  const noAuth = await handler.fetch(new Request('https://publish.workers.dev/run', { method: 'POST' }), { FX_ARCHIVE: bucket, PUBLISH_TRIGGER_SECRET: secret })
  assert.equal(noAuth.status, 404)
  const badAuth = await handler.fetch(new Request('https://publish.workers.dev/run', {
    method: 'POST',
    headers: { authorization: 'Bearer wrong' },
  }), { FX_ARCHIVE: bucket, PUBLISH_TRIGGER_SECRET: secret })
  assert.equal(badAuth.status, 404)

  // Dry run with valid bearer -> 200 dry_run and 0 R2 writes.
  const dryRes = await handler.fetch(new Request('https://publish.workers.dev/run', {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}` },
  }), { FX_ARCHIVE: bucket, PUBLISH_TRIGGER_SECRET: secret, FX_PUBLISH_DRY_RUN: '1' })
  assert.equal(dryRes.status, 200)
  const dryBody = await dryRes.json()
  assert.equal(dryBody.status, 'dry_run')
  assert.equal(dryBody.objectCount, 6)
  assert.equal(bucket.putLog.length, 0)

  // Real manual trigger -> 200 published.
  const pubRes = await handler.fetch(new Request('https://publish.workers.dev/run', {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}` },
  }), { FX_ARCHIVE: bucket, PUBLISH_TRIGGER_SECRET: secret })
  assert.equal(pubRes.status, 200)
  const pubBody = await pubRes.json()
  assert.equal(pubBody.status, 'published')
  assert.equal(pubBody.objectCount, 6)
  assert.ok(logs.every((line) => !line.includes(secret)), 'trigger secret must never appear in logs')
})

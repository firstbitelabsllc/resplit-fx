// fault-table tests driving the real `createHandler(...).scheduled(...)`
// and `.fetch(...)` with an injected fetch, injected clock (`controller.scheduledTime`),
// fake Sentry SDK, and captured `[FX_PUBLISH]` logs.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const FIXTURES = path.join(__dirname, 'fixtures', 'fx-publish')
const PUBLISH_DATE = '2026-11-11'
const PRIOR_DATE = '2026-11-10'
const TOMORROW_DATE = '2026-11-12'
const PAGES_HOST = 'resplit-currency-api.pages.dev'
const ASSET_BASE_URL = `https://${PAGES_HOST}`
const ER_API_URL = 'https://open.er-api.com/v6/latest/EUR'
const FRANKFURTER_URL = 'https://api.frankfurter.app/latest?base=EUR'
const CRON_EXPR = '0 1-23 * * *'

const ER_API_TEXT = fs.readFileSync(path.join(FIXTURES, `er-api-${PUBLISH_DATE}.json`), 'utf8')
const FRANKFURTER_TEXT = fs.readFileSync(path.join(FIXTURES, `frankfurter-${PUBLISH_DATE}.json`), 'utf8')
const COUNTRY_JSON_TEXT = fs.readFileSync(path.join(ROOT, 'country.json'), 'utf8')
const SKELETON_PACKAGE = JSON.parse(fs.readFileSync(path.join(ROOT, 'skeleton-package.json'), 'utf8'))
const currscript = require('../currscript.js')

function erApiPayloadFor(date, { mutate } = {}) {
  const data = JSON.parse(ER_API_TEXT)
  data.time_last_update_utc = new Date(`${date}T00:02:32Z`).toUTCString().replace('GMT', '+0000')
  const next = new Date(`${date}T00:31:42Z`)
  next.setUTCDate(next.getUTCDate() + 1)
  data.time_next_update_utc = next.toUTCString().replace('GMT', '+0000')
  if (mutate) mutate(data)
  return JSON.stringify(data)
}

// Complete 30-day archive up to PRIOR_DATE so healthy publish runs emit zero
// captures (no unrelated history_window_shorter_than_30_days noise).
function buildPublishedYesterday() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-late-archive-'))
  for (const name of fs.readdirSync(path.join(ROOT, 'snapshot-archive'))) {
    if (/^\d{4}-\d{2}-\d{2}\.json$/.test(name) && name.slice(0, 10) <= PRIOR_DATE) {
      fs.copyFileSync(path.join(ROOT, 'snapshot-archive', name), path.join(dir, name))
    }
  }
  // Fill the single historical gap inside the 30-day window (2026-10-13) from 2026-10-12.
  const missing = '2026-10-13'
  if (!fs.existsSync(path.join(dir, `${missing}.json`))) {
    const donor = JSON.parse(fs.readFileSync(path.join(dir, '2026-10-12.json'), 'utf8'))
    fs.writeFileSync(path.join(dir, `${missing}.json`), JSON.stringify({ ...donor, date: missing }))
  }
  const snapshots = currscript.loadAllSnapshotsFromArchive({ archiveDir: dir, latestDate: PRIOR_DATE })
  const manifest = currscript.buildArchiveManifest({
    availableDates: snapshots.map((snapshot) => snapshot.date),
    latestRates: snapshots[snapshots.length - 1].rates,
    snapshots,
    generatedAt: `${PRIOR_DATE}T01:00:00.000Z`
  })
  const files = new Map([
    ['meta.min.json', JSON.stringify({ latestDate: PRIOR_DATE })],
    ['archive-manifest.min.json', JSON.stringify(manifest)]
  ])
  for (const [year, payload] of Object.entries(currscript.buildArchiveYearPayloads(snapshots))) {
    files.set(`archive-years/${year}.min.json`, JSON.stringify(payload))
  }
  return files
}

let cachedYesterday = null
function publishedYesterday() {
  cachedYesterday ??= buildPublishedYesterday()
  return cachedYesterday
}

class FakeWorld {
  constructor() {
    this.assets = new Map()
    this.branches = new Map()
    this.pendingBranches = new Map()
    this.writeCalls = []
    this.deployments = []
    this.deploymentIdOverride = undefined
    this.failPagesApi = null
    this.failPagesTransport = null
    this.routes = {
      [ER_API_URL]: ER_API_TEXT,
      [FRANKFURTER_URL]: FRANKFURTER_TEXT
    }
    this.httpStatus = {}
    // Set of branch names ('main', 'latest', PUBLISH_DATE) whose accepted
    // deployments stay unserved until flushPending() is called.
    this.holdBranches = new Set()
    const yesterday = publishedYesterday()
    this.seedBranch('main', yesterday)
    this.seedBranch('latest', yesterday)
  }

  seedBranch(branch, files) {
    this.branches.set(branch, new Map([...files].map(([name, text]) => [name, Buffer.from(text)])))
  }

  flushPending(branchNames = null) {
    const targets = branchNames ? [...branchNames] : [...this.pendingBranches.keys()]
    for (const branch of targets) {
      if (!this.pendingBranches.has(branch)) continue
      this.branches.set(branch, this.pendingBranches.get(branch))
      this.pendingBranches.delete(branch)
      this.holdBranches.delete(branch)
    }
  }

  fetch = async (input, init = {}) => {
    const url = new URL(String(input))
    if (url.host === 'api.cloudflare.com') return this.api(url, init)
    if (url.host === PAGES_HOST || url.host.endsWith(`.${PAGES_HOST}`)) {
      const branch = url.host === PAGES_HOST ? 'main' : url.host.slice(0, -PAGES_HOST.length - 1)
      const body = this.branches.get(branch)?.get(url.pathname.slice(1))
      return body ? new Response(body, { status: 200 }) : new Response('not found', { status: 404 })
    }
    const key = String(input)
    if (this.httpStatus[key]) {
      return new Response(this.routes[key] ?? 'upstream error', { status: this.httpStatus[key] })
    }
    const routed = this.routes[key]
    return routed !== undefined ? new Response(routed, { status: 200 }) : new Response('not found', { status: 404 })
  }

  async api(url, init) {
    const method = init.method || 'GET'
    const route = url.pathname.replace('/client/v4', '')
    if (this.failPagesTransport && route.includes(this.failPagesTransport.match)) {
      throw new Error(this.failPagesTransport.message)
    }
    if (this.failPagesApi && route.includes(this.failPagesApi.match) && (!this.failPagesApi.method || this.failPagesApi.method === method)) {
      return Response.json(
        { success: false, errors: [{ code: this.failPagesApi.code, message: this.failPagesApi.message }] },
        { status: this.failPagesApi.status }
      )
    }
    if (method !== 'GET') this.writeCalls.push(`${method} ${route}`)
    const ok = (result) => Response.json({ success: true, errors: [], result })
    const projectPrefix = /^\/accounts\/[^/]+\/pages\/projects\/resplit-currency-api/
    if (projectPrefix.test(route) && route.endsWith('/upload-token')) {
      return ok({ jwt: 'upload-jwt' })
    }
    if (route === '/pages/assets/check-missing') {
      const body = JSON.parse(init.body)
      return ok(body.hashes.filter((hash) => !this.assets.has(hash)))
    }
    if (route === '/pages/assets/upload') {
      for (const entry of JSON.parse(init.body)) {
        this.assets.set(entry.key, { bytes: Buffer.from(entry.value, 'base64'), contentType: entry.metadata.contentType })
      }
      return ok(null)
    }
    if (route === '/pages/assets/upsert-hashes') return ok(null)
    if (projectPrefix.test(route) && route.endsWith('/deployments') && method === 'POST') {
      const branch = init.body.get('branch')
      const manifest = JSON.parse(init.body.get('manifest'))
      const files = new Map()
      for (const [key, hash] of Object.entries(manifest)) {
        const asset = this.assets.get(hash)
        if (!asset) return Response.json({ success: false, errors: [{ code: 8000096, message: `missing ${hash}` }] }, { status: 400 })
        files.set(key.slice(1), asset.bytes)
      }
      if (this.holdBranches.has(branch)) {
        this.pendingBranches.set(branch, files)
      } else {
        this.branches.set(branch, files)
      }
      const id = this.deploymentIdOverride !== undefined ? this.deploymentIdOverride : `dep-${branch}-${this.deployments.length + 1}`
      this.deployments.unshift({
        id,
        environment: branch === 'main' ? 'production' : 'preview',
        latest_stage: { name: 'deploy', status: 'success' }
      })
      return ok({ id, url: `https://${branch}.${PAGES_HOST}` })
    }
    if (projectPrefix.test(route) && route.endsWith('/deployments') && method === 'GET') {
      return ok(this.deployments)
    }
    return Response.json({ success: false, errors: [{ code: 7003, message: 'no route' }] }, { status: 404 })
  }
}

function createFakeSentry() {
  const checkIns = []
  const captures = []
  let nextCheckIn = 1
  return {
    checkIns,
    captures,
    sdk: {
      captureCheckIn(payload, monitorConfig) {
        const id = payload.checkInId || `ci-${nextCheckIn++}`
        checkIns.push({ ...payload, checkInId: id, ...(monitorConfig ? { monitorConfig } : {}) })
        return id
      },
      withScope(fn) {
        const scopeState = { level: null, tags: {}, contexts: {} }
        this._activeScope = scopeState
        try {
          fn({
            setLevel: (level) => { scopeState.level = level },
            setTag: (key, value) => { scopeState.tags[key] = value },
            setContext: (key, value) => { scopeState.contexts[key] = value }
          })
        } finally {
          this._activeScope = null
        }
      },
      captureException(error) {
        captures.push({
          kind: 'exception',
          error,
          message: error?.message ?? String(error),
          signal: this._activeScope?.tags?.['monitoring.signal'] ?? null,
          tags: { ...(this._activeScope?.tags ?? {}) },
          context: { ...(this._activeScope?.contexts?.monitoring ?? {}) }
        })
      },
      captureMessage(message) {
        captures.push({
          kind: 'message',
          message,
          signal: this._activeScope?.tags?.['monitoring.signal'] ?? null,
          tags: { ...(this._activeScope?.tags ?? {}) },
          context: { ...(this._activeScope?.contexts?.monitoring ?? {}) }
        })
      },
      async flush() { return true }
    }
  }
}

function makeEnv(overrides = {}) {
  return {
    ASSET_BASE_URL,
    PAGES_PROJECT_NAME: 'resplit-currency-api',
    PAGES_PRODUCTION_BRANCH: 'main',
    CLOUDFLARE_ACCOUNT_ID: 'acct',
    CLOUDFLARE_PAGES_API_TOKEN: 'secret-pages-api-token-value',
    SENTRY_DSN: 'https://public@o0.ingest.sentry.io/1',
    SENTRY_ENVIRONMENT: 'production',
    PUBLISH_TRIGGER_SECRET: 'secret-trigger-bearer-value',
    ...overrides
  }
}

async function runScheduled(world, { hourUtc, date = PUBLISH_DATE, env = makeEnv(), cron = CRON_EXPR } = {}) {
  const { createHandler } = await import('../worker/src/fx-publish/handler.mjs')
  const sentry = createFakeSentry()
  const logs = []
  const sleeps = []
  const writesBefore = world.writeCalls.length
  const handler = createHandler({
    countryJsonText: COUNTRY_JSON_TEXT,
    skeletonPackage: SKELETON_PACKAGE,
    fetchImpl: world.fetch,
    sentrySdk: sentry.sdk,
    sleep: async (ms) => { sleeps.push(ms) },
    writeLine: (level, line) => {
      assert.ok(line.startsWith('[FX_PUBLISH] '), `unexpected log prefix: ${line}`)
      logs.push({ level, raw: line, payload: JSON.parse(line.slice('[FX_PUBLISH] '.length)) })
    }
  })
  const scheduledTime = Date.parse(`${date}T${String(hourUtc).padStart(2, '0')}:00:00.000Z`)
  let error = null
  try {
    await handler.scheduled({ scheduledTime, cron }, env)
  } catch (caught) {
    error = caught
  }
  const outcomeLogs = logs.filter((entry) => entry.payload['monitoring.signal'] === 'fx_publish_run')
  assert.equal(outcomeLogs.length, 1, `expected exactly 1 fx_publish_run log, got ${outcomeLogs.length}`)
  return {
    error,
    logs,
    outcomeLog: outcomeLogs[0],
    warnLogs: logs.filter((entry) => entry.level === 'warn'),
    errorLogs: logs.filter((entry) => entry.level === 'error'),
    checkIns: sentry.checkIns,
    finalCheckIn: sentry.checkIns[sentry.checkIns.length - 1],
    captures: sentry.captures,
    writeCalls: world.writeCalls.slice(writesBefore),
    sleeps
  }
}

test('monitor config and schedule constants match the hourly contract', async () => {
  const monitoring = await import('../worker/src/fx-publish/monitoring.mjs')
  const publisher = await import('../worker/src/fx-publish/publisher.mjs')
  assert.equal(monitoring.UPSTREAM_OVERDUE_HOUR_UTC, 12)
  assert.equal(monitoring.DAY_UNPUBLISHED_HOUR_UTC, 23)
  assert.deepEqual(monitoring.DAILY_PUBLISH_MONITOR_CONFIG, {
    schedule: { type: 'crontab', value: '0 1-23 * * *' },
    checkinMargin: 30,
    maxRuntime: 15,
    timezone: 'UTC',
    failureIssueThreshold: 1,
    recoveryThreshold: 1
  })
  assert.equal(publisher.READBACK_ATTEMPTS, 24)
  assert.equal(publisher.READBACK_DELAY_MS, 5_000)
})

test('fault row 1: table late at 01:00 and posted by 05:00 waits silently then publishes', async () => {
  const world = new FakeWorld()
  world.routes[ER_API_URL] = erApiPayloadFor(PRIOR_DATE)

  for (const hour of [1, 2, 3, 4]) {
    const run = await runScheduled(world, { hourUtc: hour })
    assert.equal(run.error, null)
    assert.equal(run.outcomeLog.level, 'warn')
    assert.equal(run.warnLogs.length, 1, `hour ${hour}: exactly one warn line`)
    assert.equal(run.errorLogs.length, 0, `hour ${hour}: no error log`)
    assert.deepEqual(run.captures, [], `hour ${hour}: no Sentry captures`)
    assert.deepEqual(run.writeCalls, [], `hour ${hour}: zero Pages writes`)
    assert.equal(run.checkIns[0].status, 'in_progress')
    assert.equal(run.finalCheckIn.status, 'ok')
    assert.equal(run.outcomeLog.payload.outcome, 'waiting_for_upstream')
    assert.equal(run.outcomeLog.payload.publish_date, PUBLISH_DATE)
    assert.equal(run.outcomeLog.payload.trigger, 'cron')
    assert.equal(run.outcomeLog.payload.cron, CRON_EXPR)
    assert.equal(run.outcomeLog.payload.scheduled_hour_utc, hour)
    assert.equal(run.outcomeLog.payload.upstream_date, PRIOR_DATE)
    assert.match(run.outcomeLog.payload.upstream_last_update_utc, /10 Nov 2026/)
    assert.match(run.outcomeLog.payload.upstream_next_update_utc, /11 Nov 2026/)
    assert.ok(run.outcomeLog.payload.upstream_age_hours > 24, `hour ${hour}: age > 24h`)
    assert.equal(run.outcomeLog.payload.served_production, PRIOR_DATE)
    assert.equal(run.outcomeLog.payload.served_latest, PRIOR_DATE)
    assert.equal(run.outcomeLog.payload.error, undefined)
  }

  // At 05:00 UTC er-api posts today's table.
  world.routes[ER_API_URL] = ER_API_TEXT
  const publish = await runScheduled(world, { hourUtc: 5 })
  assert.equal(publish.error, null)
  assert.equal(publish.outcomeLog.level, 'info')
  assert.equal(publish.outcomeLog.payload.outcome, 'published')
  assert.equal(publish.outcomeLog.payload.publish_date, PUBLISH_DATE)
  assert.equal(publish.outcomeLog.payload.upstream_date, PUBLISH_DATE)
  assert.equal(publish.outcomeLog.payload.secondary_date, PUBLISH_DATE)
  assert.ok(publish.outcomeLog.payload.file_count > 1000)
  assert.ok(publish.outcomeLog.payload.uploaded_count > 0)
  assert.equal(publish.outcomeLog.payload.served_production, PUBLISH_DATE)
  assert.equal(publish.outcomeLog.payload.served_latest, PUBLISH_DATE)
  assert.equal(publish.outcomeLog.payload.served_dated, PUBLISH_DATE)
  assert.deepEqual(publish.captures, [])
  assert.equal(publish.finalCheckIn.status, 'ok')
  assert.ok(publish.writeCalls.length > 0)

  // At 06:00 UTC the idempotency gate stops with zero writes.
  const noop = await runScheduled(world, { hourUtc: 6 })
  assert.equal(noop.error, null)
  assert.equal(noop.outcomeLog.payload.outcome, 'already_published')
  assert.deepEqual(noop.writeCalls, [])
  assert.deepEqual(noop.captures, [])
  assert.equal(noop.finalCheckIn.status, 'ok')
})

test('fault row 2: table never posts pages once at 12:00 (fx_upstream_overdue) and once at 23:00 (fx_day_unpublished)', async () => {
  const world = new FakeWorld()
  world.routes[ER_API_URL] = erApiPayloadFor(PRIOR_DATE)

  const allCaptures = []
  for (let hour = 1; hour <= 23; hour += 1) {
    const run = await runScheduled(world, { hourUtc: hour })
    assert.equal(run.error, null, `hour ${hour}`)
    assert.equal(run.outcomeLog.payload.outcome, 'waiting_for_upstream', `hour ${hour}`)
    assert.equal(run.finalCheckIn.status, 'ok', `hour ${hour}`)
    assert.deepEqual(run.writeCalls, [], `hour ${hour}: zero Pages writes`)
    for (const capture of run.captures) allCaptures.push({ hour, ...capture })
  }

  assert.deepEqual(
    allCaptures.map(({ hour, signal }) => ({ hour, signal })),
    [
      { hour: 12, signal: 'fx_upstream_overdue' },
      { hour: 23, signal: 'fx_day_unpublished' }
    ]
  )
  assert.match(allCaptures[0].message, /2026-11-11.*12:00 UTC.*2026-11-10/)
  assert.match(allCaptures[1].message, /2026-11-11/)
  assert.deepEqual(world.writeCalls, [])
})

test('fault row 3: hosts slow to serve after deploy ends published_unconfirmed, then next run is already_published', async () => {
  const world = new FakeWorld()
  world.holdBranches = new Set(['main', 'latest', PUBLISH_DATE])

  const slow = await runScheduled(world, { hourUtc: 1 })
  assert.equal(slow.error, null)
  assert.equal(slow.outcomeLog.level, 'warn')
  assert.equal(slow.outcomeLog.payload.outcome, 'published_unconfirmed')
  assert.equal(slow.outcomeLog.payload.served_production, PRIOR_DATE)
  assert.equal(slow.outcomeLog.payload.served_latest, PRIOR_DATE)
  assert.equal(slow.outcomeLog.payload.served_dated, undefined)
  assert.equal(slow.outcomeLog.payload.error, undefined)
  assert.deepEqual(slow.captures, [])
  assert.equal(slow.finalCheckIn.status, 'ok')
  assert.equal(slow.sleeps.length, 23, '24 readback polls => 23 waits of 5s')
  assert.ok(slow.sleeps.every((ms) => ms === 5_000))

  // Pages finishes serving the accepted deployments before the next hour.
  world.flushPending()
  const next = await runScheduled(world, { hourUtc: 2 })
  assert.equal(next.error, null)
  assert.equal(next.outcomeLog.level, 'info')
  assert.equal(next.outcomeLog.payload.outcome, 'already_published')
  assert.equal(next.outcomeLog.payload.served_production, PUBLISH_DATE)
  assert.equal(next.outcomeLog.payload.served_latest, PUBLISH_DATE)
  assert.equal(next.outcomeLog.payload.served_dated, PUBLISH_DATE)
  assert.deepEqual(next.writeCalls, [])
  assert.deepEqual(next.captures, [])
  assert.equal(next.finalCheckIn.status, 'ok')
})

test('fault row 3b: permanently stale alias stays quiet before 23:00 and pages fx_readback_unconfirmed at 23:00 (distinct from fx_day_unpublished)', async () => {
  const world = new FakeWorld()
  // Production and dated branch update normally, while the `latest` alias stays permanently stuck on PRIOR_DATE.
  world.holdBranches = new Set(['latest'])

  for (const hour of [1, 12, 22]) {
    const run = await runScheduled(world, { hourUtc: hour })
    assert.equal(run.error, null, `hour ${hour}`)
    assert.equal(run.outcomeLog.level, 'warn', `hour ${hour}`)
    assert.equal(run.outcomeLog.payload.outcome, 'published_unconfirmed', `hour ${hour}`)
    assert.equal(run.outcomeLog.payload.served_production, PUBLISH_DATE, `hour ${hour}`)
    assert.equal(run.outcomeLog.payload.served_latest, PRIOR_DATE, `hour ${hour}`)
    assert.equal(run.outcomeLog.payload.served_dated, PUBLISH_DATE, `hour ${hour}`)
    assert.deepEqual(run.captures, [], `hour ${hour}: transient readback lag stays quiet`)
    assert.equal(run.finalCheckIn.status, 'ok', `hour ${hour}`)
  }

  // Final scheduled check at 23:00 UTC detects the broken alias with a distinct signal.
  const final = await runScheduled(world, { hourUtc: 23 })
  assert.equal(final.error, null)
  assert.equal(final.outcomeLog.payload.outcome, 'published_unconfirmed')
  assert.equal(final.finalCheckIn.status, 'ok')
  assert.deepEqual(final.captures.map((c) => c.signal), ['fx_readback_unconfirmed'])
  assert.match(final.captures[0].message, /2026-11-11.*23:00 UTC.*latest=stale\(2026-11-10\)/)
  assert.equal(final.captures[0].context.served_production, PUBLISH_DATE)
  assert.equal(final.captures[0].context.served_latest, PRIOR_DATE)
  assert.equal(final.captures[0].context.production_state, 'serving_today')
  assert.equal(final.captures[0].context.latest_state, 'stale')
})

test('fault row 4: garbage or unparseable table fails with capture, error check-in, and zero Pages writes', async () => {
  for (const body of ['<html>502 Bad Gateway</html>', JSON.stringify({ result: 'error' }), JSON.stringify({ result: 'success', base_code: 'EUR', time_last_update_utc: 'not-a-date', rates: { EUR: 1 } })]) {
    const world = new FakeWorld()
    world.routes[ER_API_URL] = body
    const run = await runScheduled(world, { hourUtc: 1 })
    assert.ok(run.error instanceof Error)
    assert.equal(run.outcomeLog.level, 'error')
    assert.equal(run.outcomeLog.payload.outcome, 'failed')
    assert.ok(typeof run.outcomeLog.payload.error === 'string' && run.outcomeLog.payload.error.length > 0)
    assert.deepEqual(run.captures.map((c) => c.signal), ['upstream_fetch_failure', 'currency_publish_failed'])
    assert.equal(run.finalCheckIn.status, 'error')
    assert.deepEqual(run.writeCalls, [])
  }
})

test('fault row 5: table dated tomorrow fails with capture, error check-in, and zero Pages writes', async () => {
  const world = new FakeWorld()
  world.routes[ER_API_URL] = erApiPayloadFor(TOMORROW_DATE)

  const run = await runScheduled(world, { hourUtc: 1 })
  assert.ok(run.error instanceof Error)
  assert.equal(run.outcomeLog.level, 'error')
  assert.equal(run.outcomeLog.payload.outcome, 'failed')
  assert.equal(run.outcomeLog.payload.upstream_date, TOMORROW_DATE)
  assert.ok(run.outcomeLog.payload.error.length > 0)
  assert.deepEqual(run.captures.map((c) => c.signal), ['currency_publish_failed'])
  assert.equal(run.finalCheckIn.status, 'error')
  assert.deepEqual(run.writeCalls, [])
})

test('fault row 6: primary fetch HTTP 500 fails as today (and adds fx_day_unpublished at 23:00)', async () => {
  const world = new FakeWorld()
  world.httpStatus[ER_API_URL] = 500

  const early = await runScheduled(world, { hourUtc: 1 })
  assert.ok(early.error instanceof Error)
  assert.match(early.error.message, /HTTP 500/)
  assert.equal(early.outcomeLog.level, 'error')
  assert.equal(early.outcomeLog.payload.outcome, 'failed')
  assert.deepEqual(early.captures.map((c) => c.signal), ['upstream_fetch_failure', 'currency_publish_failed'])
  assert.equal(early.finalCheckIn.status, 'error')
  assert.deepEqual(early.writeCalls, [])

  const last = await runScheduled(world, { hourUtc: 23 })
  assert.ok(last.error instanceof Error)
  assert.equal(last.finalCheckIn.status, 'error')
  assert.deepEqual(last.captures.map((c) => c.signal), ['upstream_fetch_failure', 'currency_publish_failed', 'fx_day_unpublished'])
  assert.deepEqual(last.writeCalls, [])
})

test('fault row 7: >5% disagreement with Frankfurter fails as today', async () => {
  const world = new FakeWorld()
  const skewed = JSON.parse(FRANKFURTER_TEXT)
  skewed.rates.USD *= 1.1
  world.routes[FRANKFURTER_URL] = JSON.stringify(skewed)

  const run = await runScheduled(world, { hourUtc: 1 })
  assert.ok(run.error instanceof Error)
  assert.match(run.error.message, />5%/)
  assert.equal(run.outcomeLog.level, 'error')
  assert.equal(run.outcomeLog.payload.outcome, 'failed')
  assert.equal(run.outcomeLog.payload.upstream_date, PUBLISH_DATE)
  assert.equal(run.outcomeLog.payload.secondary_date, PUBLISH_DATE)
  assert.deepEqual(run.captures.map((c) => c.signal), ['fx_cross_source_disagreement'])
  assert.equal(run.finalCheckIn.status, 'error')
  assert.deepEqual(run.writeCalls, [])
})

test('fault row 8: manual POST /run while table is late returns HTTP 200 waiting_for_upstream with zero captures and no secrets logged', async () => {
  const { createHandler } = await import('../worker/src/fx-publish/handler.mjs')
  for (const hourUtc of [12, 23]) {
    const world = new FakeWorld()
    world.routes[ER_API_URL] = erApiPayloadFor(PRIOR_DATE)
    const sentry = createFakeSentry()
    const logs = []
    const env = makeEnv()
    const handler = createHandler({
      countryJsonText: COUNTRY_JSON_TEXT,
      skeletonPackage: SKELETON_PACKAGE,
      fetchImpl: world.fetch,
      sentrySdk: sentry.sdk,
      sleep: async () => {},
      clock: () => new Date(`${PUBLISH_DATE}T${String(hourUtc).padStart(2, '0')}:00:00.000Z`),
      writeLine: (level, line) => {
        logs.push({ level, raw: line, payload: JSON.parse(line.slice('[FX_PUBLISH] '.length)) })
      }
    })
    const request = new Request('https://resplit-fx-publish.example.workers.dev/run', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.PUBLISH_TRIGGER_SECRET}` }
    })
    const response = await handler.fetch(request, env)
    assert.equal(response.status, 200, `hour ${hourUtc}`)
    const body = await response.json()
    assert.deepEqual(body, {
      status: 'waiting_for_upstream',
      publishDate: PUBLISH_DATE,
      upstreamDate: PRIOR_DATE
    })
    assert.deepEqual(sentry.captures, [], `hour ${hourUtc}: manual run never raises overdue/unpublished alerts`)
    assert.deepEqual(sentry.checkIns, [], `hour ${hourUtc}: manual run never checks in to cron monitor`)
    assert.deepEqual(world.writeCalls, [])

    const outcomeLogs = logs.filter((entry) => entry.payload['monitoring.signal'] === 'fx_publish_run')
    assert.equal(outcomeLogs.length, 1)
    assert.equal(outcomeLogs[0].level, 'warn')
    assert.equal(outcomeLogs[0].payload.outcome, 'waiting_for_upstream')
    assert.equal(outcomeLogs[0].payload.trigger, 'manual')
    assert.equal(outcomeLogs[0].payload.cron, undefined)
    assert.equal(outcomeLogs[0].payload.scheduled_hour_utc, undefined)

    const allLogText = logs.map((entry) => entry.raw).join('\n')
    assert.equal(allLogText.includes(env.PUBLISH_TRIGGER_SECRET), false, 'trigger secret never logged')
    assert.equal(allLogText.includes(env.CLOUDFLARE_PAGES_API_TOKEN), false, 'pages token never logged')
    assert.equal(allLogText.includes(env.SENTRY_DSN), false, 'sentry dsn never logged')
    assert.equal(/authorization|bearer/i.test(allLogText), false, 'auth header never logged')
  }
})

test('23:00 final alarm reconciles readable production quote vs missing alias, deduplicates confirmed alarms, and retries unconfirmed Sentry delivery', async () => {
  const { createHandler } = await import('../worker/src/fx-publish/handler.mjs')
  const world = new FakeWorld()
  // Publish cleanly at 05:00 so production serves a real readable quote for PUBLISH_DATE.
  const published = await runScheduled(world, { hourUtc: 5 })
  assert.equal(published.error, null)
  assert.equal(published.outcomeLog.payload.outcome, 'published')

  // Break the `latest` alias (404 / missing) AND fail er-api at 23:00 UTC.
  world.branches.delete('latest')
  world.httpStatus[ER_API_URL] = 500

  let flushShouldSucceed = false
  const sentry = createFakeSentry()
  sentry.sdk.flush = async () => flushShouldSucceed
  const logs = []
  const handler = createHandler({
    countryJsonText: COUNTRY_JSON_TEXT,
    skeletonPackage: SKELETON_PACKAGE,
    fetchImpl: world.fetch,
    sentrySdk: sentry.sdk,
    sleep: async () => {},
    writeLine: (level, line) => {
      logs.push({ level, raw: line, payload: JSON.parse(line.slice('[FX_PUBLISH] '.length)) })
    }
  })

  const run23 = async () => {
    try {
      await handler.scheduled({ scheduledTime: Date.parse(`${PUBLISH_DATE}T23:00:00.000Z`), cron: CRON_EXPR }, makeEnv())
    } catch {
      // Expected because er-api returned 500 while attempting to repair `latest`.
    }
  }

  // First 23:00 attempt: Sentry flush returns false -> surfaces retry + unconfirmed logs safely,
  // and reconciles actual readable production quote as `fx_readback_unconfirmed` (NOT `fx_day_unpublished`).
  await run23()
  const alarmCaptures1 = sentry.captures.filter((c) => ['fx_readback_unconfirmed', 'fx_day_unpublished'].includes(c.signal))
  assert.ok(alarmCaptures1.length >= 1)
  assert.ok(alarmCaptures1.every((c) => c.signal === 'fx_readback_unconfirmed'), 'readable production must not page fx_day_unpublished')
  assert.equal(alarmCaptures1[0].context.production_state, 'serving_today')
  assert.equal(alarmCaptures1[0].context.latest_state, 'missing')
  assert.ok(logs.some((entry) => entry.payload['monitoring.signal'] === 'sentry_capture_retry'))
  assert.ok(logs.some((entry) => entry.payload['monitoring.signal'] === 'sentry_delivery_unconfirmed'))
  assert.ok(logs.some((entry) => entry.payload['monitoring.signal'] === 'sentry_checkin_unconfirmed'))

  // Second 23:00 attempt: Sentry flush succeeds -> alarm is delivered and confirmed.
  flushShouldSucceed = true
  const beforeConfirm = sentry.captures.filter((c) => c.signal === 'fx_readback_unconfirmed').length
  await run23()
  const afterConfirm = sentry.captures.filter((c) => c.signal === 'fx_readback_unconfirmed').length
  assert.equal(afterConfirm - beforeConfirm, 1, 'unconfirmed alarm retries on repeated 23:00')

  // Third 23:00 attempt: day+signal already confirmed -> zero duplicate fx_readback_unconfirmed captures.
  await run23()
  const afterRepeat = sentry.captures.filter((c) => c.signal === 'fx_readback_unconfirmed').length
  assert.equal(afterRepeat, afterConfirm, 'confirmed day+signal alarm is idempotent across repeated 23:00')
})

test('hollow meta.min.json does not return already_published, repairs only missing branches in order, and invalid deployment ID fails hard', async () => {
  const world = new FakeWorld()
  const first = await runScheduled(world, { hourUtc: 1 })
  assert.equal(first.error, null)
  assert.equal(first.outcomeLog.payload.outcome, 'published')

  // Corrupt ONLY the `latest` branch's base-rates content while leaving its meta.min.json at PUBLISH_DATE.
  world.branches.get('latest').delete('snapshots/base-rates.min.json')
  const writesBefore = world.deployments.length
  const repair = await runScheduled(world, { hourUtc: 2 })
  assert.equal(repair.error, null)
  assert.equal(repair.outcomeLog.payload.outcome, 'published')
  const newDeployments = world.deployments.slice(0, world.deployments.length - writesBefore)
  assert.deepEqual(
    newDeployments.map((d) => d.environment),
    ['preview'],
    'only the broken latest alias is redeployed (production is not re-promoted)'
  )
  assert.equal(newDeployments.length, 1)

  // Missing/invalid deployment ID from Pages API must fail hard.
  const badIdWorld = new FakeWorld()
  badIdWorld.deploymentIdOverride = ''
  const badIdRun = await runScheduled(badIdWorld, { hourUtc: 1 })
  assert.ok(badIdRun.error instanceof Error)
  assert.match(badIdRun.error.message, /Pages API create_deployment failed \(invalid_deployment_id\)/)
  assert.equal(badIdRun.finalCheckIn.status, 'error')
})

test('stale table with missing USD or comparable same-day >5% disagreement fails hard instead of waiting', async () => {
  // Stale prior-day table missing USD (still >=100 currencies) must fail hard.
  const missingUsdWorld = new FakeWorld()
  missingUsdWorld.routes[ER_API_URL] = erApiPayloadFor(PRIOR_DATE, {
    mutate: (data) => { delete data.rates.USD }
  })
  const missingUsdRun = await runScheduled(missingUsdWorld, { hourUtc: 1 })
  assert.ok(missingUsdRun.error instanceof Error)
  assert.equal(missingUsdRun.outcomeLog.payload.outcome, 'failed')
  assert.deepEqual(missingUsdRun.captures.map((c) => c.signal), ['fx_currency_set_regression'])
  assert.equal(missingUsdRun.finalCheckIn.status, 'error')
  assert.deepEqual(missingUsdRun.writeCalls, [])

  // Stale prior-day table with comparable same-day Frankfurter (>5% disagreement) must fail hard.
  const disagreeWorld = new FakeWorld()
  disagreeWorld.routes[ER_API_URL] = erApiPayloadFor(PRIOR_DATE)
  const priorFrankfurter = JSON.parse(FRANKFURTER_TEXT)
  priorFrankfurter.date = PRIOR_DATE
  priorFrankfurter.rates.USD *= 1.12
  disagreeWorld.routes[FRANKFURTER_URL] = JSON.stringify(priorFrankfurter)
  const disagreeRun = await runScheduled(disagreeWorld, { hourUtc: 1 })
  assert.ok(disagreeRun.error instanceof Error)
  assert.equal(disagreeRun.outcomeLog.payload.outcome, 'failed')
  assert.deepEqual(disagreeRun.captures.map((c) => c.signal), ['fx_cross_source_disagreement'])
  assert.equal(disagreeRun.finalCheckIn.status, 'error')
  assert.deepEqual(disagreeRun.writeCalls, [])
})

test('authenticated Pages transport and provider failures are sanitized at the boundary across logs, /run, and Sentry', async () => {
  const { createHandler } = await import('../worker/src/fx-publish/handler.mjs')
  const cases = [
    {
      name: 'provider HTTP body',
      configure: (world) => {
        world.failPagesApi = {
          match: '/deployments',
          method: 'POST',
          status: 500,
          code: 8000042,
          message: 'SYNTHETIC-PROVIDER-BODY-SENTINEL'
        }
      },
      expectedPattern: /Pages API create_deployment failed \(http_error status=500 code=8000042\)/,
      sentinel: 'SYNTHETIC-PROVIDER-BODY-SENTINEL'
    },
    {
      name: 'transport rejection',
      configure: (world) => {
        world.failPagesTransport = {
          match: '/upload-token',
          message: 'SYNTHETIC-TRANSPORT-ERROR-SENTINEL'
        }
      },
      expectedPattern: /Pages API upload_token failed \(network_error\)/,
      sentinel: 'SYNTHETIC-TRANSPORT-ERROR-SENTINEL'
    }
  ]

  for (const testCase of cases) {
    const world = new FakeWorld()
    testCase.configure(world)
    const sentry = createFakeSentry()
    const logs = []
    const env = makeEnv({ CLOUDFLARE_ACCOUNT_ID: 'acct-sensitive-id' })
    const handler = createHandler({
      countryJsonText: COUNTRY_JSON_TEXT,
      skeletonPackage: SKELETON_PACKAGE,
      fetchImpl: world.fetch,
      sentrySdk: sentry.sdk,
      sleep: async () => {},
      clock: () => new Date(`${PUBLISH_DATE}T01:00:00.000Z`),
      writeLine: (level, line) => logs.push(line)
    })
    const response = await handler.fetch(new Request('https://resplit-fx-publish.example.workers.dev/run', {
      method: 'POST',
      headers: { authorization: `Bearer ${env.PUBLISH_TRIGGER_SECRET}` }
    }), env)
    assert.equal(response.status, 500, testCase.name)
    const body = await response.json()
    assert.match(body.error, testCase.expectedPattern, testCase.name)

    const combinedSurface = [
      JSON.stringify(body),
      ...logs,
      ...sentry.captures.map((c) => JSON.stringify({ message: c.message, context: c.context }))
    ].join('\n')
    assert.equal(combinedSurface.includes(testCase.sentinel), false, `${testCase.name}: raw sentinel leaked`)
    assert.equal(combinedSurface.includes('acct-sensitive-id'), false, `${testCase.name}: account id leaked`)
    assert.equal(combinedSurface.includes(env.CLOUDFLARE_PAGES_API_TOKEN), false, `${testCase.name}: pages token leaked`)
    assert.equal(combinedSurface.includes(env.PUBLISH_TRIGGER_SECRET), false, `${testCase.name}: trigger secret leaked`)
  }
})


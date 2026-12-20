// the Cloudflare cron publisher must produce the same files as
// currscript.js for the same recorded upstream inputs, validate like
// scripts/validate-package.js, publish nothing on failure, and be idempotent.
// No live network: upstream, pages.dev and the Pages API are all fixtures.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { execFileSync, spawnSync } = require('node:child_process')

const ROOT = path.join(__dirname, '..')
const FIXTURES = path.join(__dirname, 'fixtures', 'fx-publish')
const PUBLISH_DATE = '2026-11-11'
const PRIOR_DATE = '2026-11-10'
const NOW = new Date(`${PUBLISH_DATE}T01:00:00.000Z`)
const PAGES_HOST = 'resplit-currency-api.pages.dev'
const ASSET_BASE_URL = `https://${PAGES_HOST}`
const ER_API_URL = 'https://open.er-api.com/v6/latest/EUR'
const FRANKFURTER_URL = 'https://api.frankfurter.app/latest?base=EUR'
const RECOVERY_DATE = '2025-12-10'
const GAP_FILL_DATE = '2026-01-24'
const ER_API_TEXT = fs.readFileSync(path.join(FIXTURES, `er-api-${PUBLISH_DATE}.json`), 'utf8')
const FRANKFURTER_TEXT = fs.readFileSync(path.join(FIXTURES, `frankfurter-${PUBLISH_DATE}.json`), 'utf8')

const currscript = require('../currscript.js')
const {
  MAX_QUARANTINED_ANOMALIES,
  PROTECTED_CORE_CURRENCIES,
  parseErApiSnapshot,
  quarantineGrossRateAnomalies
} = require('../scripts/lib/sources')

// The committed archive up to the day before the recorded upstream response,
// plus one reviewed recovery record (partial coverage) in an existing gap so
// the coverage serializers and incompleteDates path are exercised.
function writeFixtureArchive(dir) {
  fs.mkdirSync(dir, { recursive: true })
  for (const name of fs.readdirSync(path.join(ROOT, 'snapshot-archive'))) {
    if (/^\d{4}-\d{2}-\d{2}\.json$/.test(name) && name.slice(0, 10) <= PRIOR_DATE) {
      fs.copyFileSync(path.join(ROOT, 'snapshot-archive', name), path.join(dir, name))
    }
  }
  const anchor = JSON.parse(fs.readFileSync(path.join(dir, '2025-12-09.json'), 'utf8'))
  // Recovery records hold ISO-style three-letter codes only.
  const anchorRates = Object.fromEntries(Object.entries(anchor.rates).filter(([code]) => /^[a-z]{3}$/.test(code)))
  const withheld = 'zwl' in anchorRates ? 'zwl' : Object.keys(anchorRates).find((code) => code !== 'eur')
  const rates = Object.fromEntries(Object.entries(anchorRates).filter(([code]) => code !== withheld))
  const dispositions = Object.keys(anchorRates).sort().map((code) => code === withheld
    ? { action: 'withhold', code, reason: 'Dated source omitted this code' }
    : { action: 'include', code, reason: 'Present in the dated source' })
  fs.writeFileSync(path.join(dir, `${RECOVERY_DATE}.json`), JSON.stringify({
    date: RECOVERY_DATE,
    base: 'eur',
    rates,
    coverage: {
      complete: false,
      dispositions,
      planSha256: 'a'.repeat(64),
      source: {
        base: 'eur',
        date: RECOVERY_DATE,
        retrievedAt: '2026-11-01T00:00:00Z',
        sha256: 'b'.repeat(64),
        url: `https://example.test/rates/${RECOVERY_DATE}.json`
      }
    }
  }))
}

// URL -> response text shared by both publishers. One archive gap is
// recoverable from its dated Pages branch; every other dated URL is a 404.
function upstreamRoutes(archiveDir) {
  const gapRates = JSON.parse(fs.readFileSync(path.join(archiveDir, '2026-01-23.json'), 'utf8')).rates
  return {
    [ER_API_URL]: ER_API_TEXT,
    [FRANKFURTER_URL]: FRANKFURTER_TEXT,
    [`https://${GAP_FILL_DATE}.${PAGES_HOST}/snapshots/base-rates.min.json`]: JSON.stringify({
      date: GAP_FILL_DATE,
      base: 'eur',
      rates: Object.fromEntries(Object.entries(gapRates).map(([code, rate]) => [code.toUpperCase(), rate * 1.001]))
    })
  }
}

function readTree(root) {
  const files = new Map()
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else files.set(path.relative(root, full).split(path.sep).join('/'), fs.readFileSync(full))
    }
  }
  walk(root)
  return files
}

const PRELOAD = `
const fs = require('node:fs')
const FROZEN = Date.parse(process.env.FX_TEST_NOW)
const RealDate = Date
globalThis.Date = class FrozenDate extends RealDate {
  constructor(...args) { if (args.length === 0) super(FROZEN); else super(...args) }
  static now() { return FROZEN }
}
const routes = JSON.parse(fs.readFileSync(process.env.FX_TEST_ROUTES, 'utf8'))
globalThis.fetch = async (url) => Object.hasOwn(routes, String(url))
  ? new Response(routes[String(url)], { status: 200, headers: { 'content-type': 'application/json' } })
  : new Response('not found', { status: 404 })
`

let referenceCache = null
// Runs the unmodified currscript.js in its own git repository whose HEAD
// holds the fixture archive and no same-day snapshot, with a frozen clock and
// fixture fetch. Returns the package it writes.
function referenceRun() {
  if (referenceCache) return referenceCache
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-publish-ref-'))
  const helperDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-publish-helper-'))
  for (const name of ['currscript.js', 'country.json', 'skeleton-package.json', 'package.json']) {
    fs.copyFileSync(path.join(ROOT, name), path.join(workDir, name))
  }
  fs.cpSync(path.join(ROOT, 'scripts'), path.join(workDir, 'scripts'), { recursive: true })
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(workDir, 'node_modules'))
  fs.writeFileSync(path.join(workDir, '.gitignore'), 'node_modules\npackage/\n')
  writeFixtureArchive(path.join(workDir, 'snapshot-archive'))
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', ...args], { cwd: workDir, stdio: 'pipe' })
  git('init', '-q')
  git('add', '-A')
  git('commit', '-q', '-m', 'fixture')

  const routesPath = path.join(helperDir, 'routes.json')
  fs.writeFileSync(routesPath, JSON.stringify(upstreamRoutes(path.join(workDir, 'snapshot-archive'))))
  const preloadPath = path.join(helperDir, 'preload.js')
  fs.writeFileSync(preloadPath, PRELOAD)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(SENTRY|GITHUB|PUBLISH_DATE|date_today|CURRENCY_)/.test(key)))
  execFileSync(process.execPath, ['--require', preloadPath, 'currscript.js'], {
    cwd: workDir,
    env: { ...env, PUBLISH_DATE, FX_TEST_NOW: NOW.toISOString(), FX_TEST_ROUTES: routesPath },
    stdio: 'pipe'
  })
  referenceCache = { workDir, files: readTree(path.join(workDir, 'package')) }
  return referenceCache
}

// The published state as the Worker sees it: yesterday's production package
// (only the files the publisher reads) plus dated branches for gap fill.
function yesterdaysPublishedFiles(archiveDir, { mutatePrior } = {}) {
  const snapshots = currscript.loadAllSnapshotsFromArchive({ archiveDir, latestDate: PRIOR_DATE })
  if (mutatePrior) mutatePrior(snapshots.find((snapshot) => snapshot.date === PRIOR_DATE))
  const manifest = currscript.buildArchiveManifest({
    availableDates: snapshots.map((snapshot) => snapshot.date),
    latestRates: snapshots[snapshots.length - 1].rates,
    snapshots,
    generatedAt: '2026-11-10T01:00:00.000Z'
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

// An in-memory Cloudflare Pages project: asset store, branch deployments,
// branch hosts on pages.dev, and the Direct Upload API wrangler uses.
class FakePages {
  constructor() {
    this.assets = new Map()
    this.branches = new Map()
    this.apiCalls = []
    this.failDeployBranch = null
    this.failUpstream = null
    this.acceptWithoutServing = false
    this.unservedBranches = new Map()
    // Newest first, as GET .../deployments returns them.
    this.deployments = []
  }

  seedBranch(branch, files) {
    this.branches.set(branch, new Map([...files].map(([name, text]) => [name, Buffer.from(text)])))
  }

  fetch = async (input, init = {}) => {
    const url = new URL(String(input))
    if (url.host === 'api.cloudflare.com') return this.api(url, init)
    if (url.host === PAGES_HOST || url.host.endsWith(`.${PAGES_HOST}`)) {
      const branch = url.host === PAGES_HOST ? 'main' : url.host.slice(0, -PAGES_HOST.length - 1)
      const body = this.branches.get(branch)?.get(url.pathname.slice(1))
      return body ? new Response(body, { status: 200 }) : new Response('not found', { status: 404 })
    }
    const routed = this.routes?.[String(input)]
    if (this.failUpstream === String(input)) return new Response('upstream down', { status: 500 })
    return routed !== undefined ? new Response(routed, { status: 200 }) : new Response('not found', { status: 404 })
  }

  async api(url, init) {
    const method = init.method || 'GET'
    const route = url.pathname.replace('/client/v4', '')
    this.apiCalls.push(`${method} ${route}`)
    const ok = (result) => Response.json({ success: true, errors: [], result })
    if (route === '/accounts/acct/pages/projects/resplit-currency-api/upload-token') {
      assert.equal(init.headers.Authorization, 'Bearer api-token')
      return ok({ jwt: 'upload-jwt' })
    }
    if (route.startsWith('/pages/assets/')) {
      assert.equal(init.headers.Authorization, 'Bearer upload-jwt')
      const body = JSON.parse(init.body)
      if (route === '/pages/assets/check-missing') return ok(body.hashes.filter((hash) => !this.assets.has(hash)))
      if (route === '/pages/assets/upload') {
        for (const entry of body) {
          assert.equal(entry.base64, true)
          this.assets.set(entry.key, { bytes: Buffer.from(entry.value, 'base64'), contentType: entry.metadata.contentType })
        }
        return ok(null)
      }
      if (route === '/pages/assets/upsert-hashes') return ok(null)
    }
    if (route === '/accounts/acct/pages/projects/resplit-currency-api/deployments' && method === 'POST') {
      assert.equal(init.headers.Authorization, 'Bearer api-token')
      const branch = init.body.get('branch')
      if (this.failDeployBranch === branch) {
        return Response.json({ success: false, errors: [{ code: 8000000, message: 'injected failure' }] }, { status: 500 })
      }
      const manifest = JSON.parse(init.body.get('manifest'))
      const files = new Map()
      for (const [key, hash] of Object.entries(manifest)) {
        const asset = this.assets.get(hash)
        if (!asset) return Response.json({ success: false, errors: [{ code: 8000096, message: `missing ${hash}` }] }, { status: 400 })
        files.set(key.slice(1), asset.bytes)
      }
      ;(this.acceptWithoutServing ? this.unservedBranches : this.branches).set(branch, files)
      this.deployments.unshift({ id: `dep-${branch}`, environment: branch === 'main' ? 'production' : 'preview', latest_stage: { name: 'deploy', status: 'success' } })
      return ok({ id: `dep-${branch}`, url: `https://${branch}.${PAGES_HOST}` })
    }
    if (route === '/accounts/acct/pages/projects/resplit-currency-api/deployments' && method === 'GET') {
      assert.equal(init.headers.Authorization, 'Bearer api-token')
      return ok(this.deployments)
    }
    return Response.json({ success: false, errors: [{ code: 7003, message: 'no route' }] }, { status: 404 })
  }
}

let modulesPromise
function workerModules() {
  modulesPromise ??= Promise.all([
    import('../worker/src/fx-publish/publisher.mjs'),
    import('../worker/src/fx-publish/pages-upload.mjs'),
    import('../worker/src/fx-publish/validate.mjs'),
    import('../worker/src/fx-publish/monitoring.mjs')
  ]).then(([publisher, pagesUpload, validate, monitoring]) => ({ publisher, pagesUpload, validate, monitoring }))
  return modulesPromise
}

function newWorld({ mutatePrior } = {}) {
  const archiveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-publish-archive-'))
  writeFixtureArchive(archiveDir)
  const pages = new FakePages()
  pages.routes = upstreamRoutes(archiveDir)
  const yesterday = yesterdaysPublishedFiles(archiveDir, { mutatePrior })
  pages.seedBranch('main', yesterday)
  pages.seedBranch('latest', yesterday)
  pages.seedBranch(GAP_FILL_DATE, new Map([['snapshots/base-rates.min.json', pages.routes[`https://${GAP_FILL_DATE}.${PAGES_HOST}/snapshots/base-rates.min.json`]]]))
  return pages
}

async function publishOnce(pages, { now = NOW } = {}) {
  const { publisher, pagesUpload } = await workerModules()
  const captures = []
  const warnings = []
  const apiCallsBefore = pages.apiCalls.length
  let result
  let error
  try {
    result = await publisher.runDailyPublish({
      now,
      fetchImpl: pages.fetch,
      assetBaseUrl: ASSET_BASE_URL,
      countryJsonText: fs.readFileSync(path.join(ROOT, 'country.json'), 'utf8'),
      skeletonPackage: JSON.parse(fs.readFileSync(path.join(ROOT, 'skeleton-package.json'), 'utf8')),
      createPages: () => pagesUpload.createPagesClient({
        accountId: 'acct',
        apiToken: 'api-token',
        projectName: 'resplit-currency-api',
        fetchImpl: pages.fetch,
        sleep: async () => {}
      }),
      sleep: async () => {},
      capture: async (issue) => { captures.push(issue) },
      warn: (message) => { warnings.push(message) }
    })
  } catch (caught) {
    error = caught
  }
  return {
    result,
    error,
    captures: captures.filter((issue) => issue.signal !== 'history_window_shorter_than_30_days'),
    allCaptures: captures,
    warnings,
    apiCalls: pages.apiCalls.slice(apiCallsBefore)
  }
}

test('asset hashes match wrangler pages deploy (blake3 over base64 plus extension)', async () => {
  const { pagesUpload } = await workerModules()
  assert.equal(pagesUpload.encodeAsset('index.js', '').hash, 'a6afb12e4123b716c459ec5064b4061c')
  assert.equal(pagesUpload.encodeAsset('meta.json', '{}').hash, 'ec47da64e7da6749028b38bc647d8a22')
  assert.equal(pagesUpload.encodeAsset('meta.json', '{}').contentType, 'application/json')
  assert.equal(pagesUpload.encodeAsset('index.js', '').contentType, 'application/javascript')
  let blake3Wasm
  try {
    blake3Wasm = require('blake3-wasm')
  } catch {
    return
  }
  const country = fs.readFileSync(path.join(ROOT, 'country.json'))
  const samples = [0, 1, 767, 768, 769, 1023, 1024, 1025, 2048, 3073, 150_000].map((length) => 'x'.repeat(length))
  for (const text of [...samples, country.toString('utf8')]) {
    const wranglerHash = blake3Wasm.hash(Buffer.from(text).toString('base64') + 'json').toString('hex').slice(0, 32)
    assert.equal(pagesUpload.encodeAsset('a.json', text).hash, wranglerHash, `length ${text.length}`)
  }
})

test('the cron publisher deploys byte-equal files to currscript.js for the same upstream inputs', async () => {
  const reference = referenceRun()
  const pages = newWorld()
  const { result, error, allCaptures: captures, warnings } = await publishOnce(pages)
  assert.equal(error, undefined, error?.stack)
  assert.equal(result.status, 'published')
  assert.deepEqual(result.deployments.map((deployment) => deployment.branch), [PUBLISH_DATE, 'latest', 'main'])
  // The fixture archive carries forward an already-known gap (2026-10-13 < PRIOR_DATE),
  // so it logs a warning without firing a repeat Sentry error capture and still publishes.
  assert.deepEqual(captures, [])
  assert.ok(
    warnings.some((message) => message.includes('29/30') && message.includes('2026-10-13')),
    `expected warning mentioning 29/30 and 2026-10-13, got: ${JSON.stringify(warnings)}`
  )

  for (const branch of ['main', 'latest', PUBLISH_DATE]) {
    const deployed = pages.branches.get(branch)
    assert.deepEqual([...deployed.keys()].sort(), [...reference.files.keys()].sort(), `${branch} file set`)
    for (const [name, bytes] of reference.files) {
      assert.ok(deployed.get(name).equals(bytes), `${branch}: ${name} differs from currscript.js output`)
    }
  }

  // The fixture exercises the paths that matter for parity.
  const manifest = JSON.parse(reference.files.get('archive-manifest.json'))
  assert.equal(manifest.latestDate, PUBLISH_DATE)
  assert.ok(manifest.availableDates.includes(GAP_FILL_DATE), 'gap-fill from a dated branch')
  assert.equal(manifest.incompleteDates.find((entry) => entry.date === RECOVERY_DATE)?.partialRecovery, true)
  assert.match(reference.files.get(`archive/${RECOVERY_DATE}.json`).toString(), /"coverage"/)
  assert.ok(reference.files.get('country.json').equals(fs.readFileSync(path.join(ROOT, 'country.json'))))
  const snapshot = JSON.parse(reference.files.get('snapshots/base-rates.json'))
  assert.equal(snapshot.publishedSource, 'er-api')
  assert.ok(snapshot.agreement.intersectionCount >= 20)
  assert.deepEqual(snapshot.trustedCurrencyBaseline.sources.map((source) => source.kind), ['latest_prior_archive'])
  assert.equal(reference.files.size, pages.branches.get('main').size)
})

test('a second run on the same day makes no Cloudflare API calls', async () => {
  const pages = newWorld()
  const first = await publishOnce(pages)
  assert.equal(first.result.status, 'published')
  const second = await publishOnce(pages, { now: new Date(`${PUBLISH_DATE}T03:30:00.000Z`) })
  assert.equal(second.error, undefined)
  assert.deepEqual(second.result, { status: 'already_published', publishDate: PUBLISH_DATE })
  assert.deepEqual(second.apiCalls, [])
  assert.deepEqual(second.captures, [])
})

test('a failure after the first deployments is finished by the next run, then the run after is a no-op', async () => {
  const pages = newWorld()
  pages.failDeployBranch = 'main'
  const failed = await publishOnce(pages)
  assert.match(failed.error.message, /Pages API create_deployment failed \(http_error status=500 code=8000000\)/)
  assert.equal(failed.error.message.includes('injected failure'), false, 'raw provider message must not leak')
  assert.deepEqual(failed.captures.map((issue) => issue.signal), ['cloudflare_deploy_failure'])
  assert.deepEqual(failed.captures[0].context.completed_branches, [PUBLISH_DATE, 'latest'])
  assert.equal(JSON.parse(pages.branches.get('main').get('meta.min.json')).latestDate, PRIOR_DATE)

  pages.failDeployBranch = null
  const recovered = await publishOnce(pages, { now: new Date(`${PUBLISH_DATE}T03:30:00.000Z`) })
  assert.equal(recovered.error, undefined, recovered.error?.stack)
  assert.equal(recovered.result.status, 'published')
  // Dated branch and latest alias already served valid PUBLISH_DATE content, so
  // only the missing production branch (`main`) is repaired.
  const deployCalls = recovered.apiCalls.filter((call) => call.endsWith('/deployments') && call.startsWith('POST '))
  assert.equal(deployCalls.length, 1)
  assert.deepEqual(recovered.result.deployments.map((deployment) => deployment.branch), ['main'])
  // Only files carrying generatedAt changed between the two builds.
  assert.deepEqual(recovered.result.uploadedCount, 4)
  for (const branch of ['main', 'latest', PUBLISH_DATE]) {
    assert.equal(JSON.parse(pages.branches.get(branch).get('meta.min.json')).latestDate, PUBLISH_DATE)
  }

  const third = await publishOnce(pages, { now: new Date(`${PUBLISH_DATE}T06:30:00.000Z`) })
  assert.equal(third.result.status, 'already_published')
  assert.deepEqual(third.apiCalls, [])
})

test('a deployment Pages accepts but never serves ends published_unconfirmed on the daily run, and fails strict backfill', async () => {
  const { publisher, pagesUpload } = await workerModules()
  const pages = newWorld()
  const sleeps = []
  const captures = []
  pages.acceptWithoutServing = true
  const dailyResult = await publisher.runDailyPublish({
    now: NOW,
    fetchImpl: pages.fetch,
    assetBaseUrl: ASSET_BASE_URL,
    countryJsonText: fs.readFileSync(path.join(ROOT, 'country.json'), 'utf8'),
    skeletonPackage: JSON.parse(fs.readFileSync(path.join(ROOT, 'skeleton-package.json'), 'utf8')),
    createPages: () => pagesUpload.createPagesClient({
      accountId: 'acct',
      apiToken: 'api-token',
      projectName: 'resplit-currency-api',
      fetchImpl: pages.fetch,
      sleep: async () => {}
    }),
    sleep: async (ms) => { sleeps.push(ms) },
    capture: async (issue) => { captures.push(issue) }
  })
  assert.equal(dailyResult.status, 'published_unconfirmed')
  assert.deepEqual(
    captures.filter((issue) => issue.signal !== 'history_window_shorter_than_30_days'),
    []
  )
  assert.equal(sleeps.length, publisher.READBACK_ATTEMPTS - 1)
  assert.equal(pages.unservedBranches.size, 3)

  // Backfill keeps strict readback and throws + reports cloudflare_deploy_failure.
  const backfillPages = newWorld()
  backfillPages.acceptWithoutServing = true
  const backfill = await backfillOnce(backfillPages, [savedDay(PUBLISH_DATE)])
  assert.match(backfill.error?.message ?? '', /hosts are not serving 2026-11-11/)
  assert.deepEqual(
    backfill.captures.filter((issue) => issue.signal !== 'history_window_shorter_than_30_days').map((issue) => issue.signal),
    ['cloudflare_deploy_failure']
  )
  assert.deepEqual(
    backfill.captures.find((issue) => issue.signal === 'cloudflare_deploy_failure').context.completed_branches,
    [PUBLISH_DATE, 'latest', 'main']
  )
})

test('a failed upstream fetch publishes nothing and reports to Sentry', async () => {
  const pages = newWorld()
  pages.failUpstream = ER_API_URL
  const run = await publishOnce(pages)
  assert.match(run.error.message, /Primary FX source unavailable.*HTTP 500/)
  assert.deepEqual(run.captures.map((issue) => issue.signal), ['upstream_fetch_failure', 'currency_publish_failed'])
  assert.deepEqual(run.apiCalls, [])
  assert.equal(pages.branches.has(PUBLISH_DATE), false)
})

test('a late upstream table waits without publishing on the daily run, while backfill still refuses a stale saved day', async () => {
  const pages = newWorld()
  const stale = JSON.parse(ER_API_TEXT)
  stale.time_last_update_utc = 'Tue, 10 Nov 2026 00:02:32 +0000'
  pages.routes[ER_API_URL] = JSON.stringify(stale)
  const run = await publishOnce(pages)
  assert.equal(run.error, undefined, run.error?.stack)
  assert.deepEqual(run.result, {
    status: 'waiting_for_upstream',
    publishDate: PUBLISH_DATE,
    upstreamDate: PRIOR_DATE
  })
  assert.deepEqual(run.captures, [])
  assert.deepEqual(run.apiCalls, [])

  const backfillPages = newWorld()
  const backfill = await backfillOnce(backfillPages, [savedDay(PUBLISH_DATE, { erApiText: JSON.stringify(stale) })])
  assert.match(backfill.error?.message ?? '', /waiting for 2026-11-11/)
  assert.deepEqual(backfill.apiCalls, [])
})

test('a package that fails validation publishes nothing and reports to Sentry', async () => {
  const pages = newWorld({ mutatePrior: (snapshot) => { snapshot.rates.jpy = snapshot.rates.jpy / 3 } })
  const run = await publishOnce(pages)
  assert.match(run.error.message, /rate-sanity: 1 currency\(ies\) jumped >2x vs 2026-11-10/)
  assert.deepEqual(run.captures.map((issue) => issue.signal), ['validate_package_failed'])
  assert.deepEqual(run.apiCalls, [])
})

test('bounded non-core gross jumps quarantine and carry forward trusted rates', () => {
  assert.equal(MAX_QUARANTINED_ANOMALIES, 3)
  assert.ok(PROTECTED_CORE_CURRENCIES.has('usd'))
  const result = quarantineGrossRateAnomalies({
    candidateRates: { EUR: 1, ZWG: 2, ZWL: 2 },
    priorTrustedSnapshot: { date: '2026-12-02', rates: { eur: 1, zwg: 28.9555, zwl: 28.9555 } }
  })
  assert.deepEqual(result.rates, { eur: 1, zwg: 28.9555, zwl: 28.9555 })
  assert.deepEqual(result.quarantinedAnomalies.map(({ code, priorDate, priorRate, rejectedUpstreamRate }) => ({ code, priorDate, priorRate, rejectedUpstreamRate })), [
    { code: 'zwg', priorDate: '2026-12-02', priorRate: 28.9555, rejectedUpstreamRate: 2 },
    { code: 'zwl', priorDate: '2026-12-02', priorRate: 28.9555, rejectedUpstreamRate: 2 }
  ])
  assert.equal(result.refused, false)
})

test('core and unbounded gross jumps fail closed without mutation', () => {
  const prior = { date: '2026-12-02', rates: { usd: 1, jpy: 150, aed: 4, zwg: 28.9555, zwl: 28.9555, xaa: 1, xab: 1, xac: 1, xad: 1 } }
  const core = quarantineGrossRateAnomalies({
    candidateRates: { usd: 3, jpy: 500, aed: 12, zwg: 2 },
    priorTrustedSnapshot: prior
  })
  assert.equal(core.refused, true)
  assert.deepEqual(core.quarantinedAnomalies, [])
  assert.equal(core.rates.usd, 3)
  assert.equal(core.rates.jpy, 500)
  assert.equal(core.rates.aed, 12)

  const unbounded = quarantineGrossRateAnomalies({
    candidateRates: { ...prior.rates, zwg: 2, zwl: 2, xaa: 3, xab: 3, xac: 3, xad: 3 },
    priorTrustedSnapshot: prior
  })
  assert.equal(unbounded.refused, true)
  assert.equal(unbounded.gross.length, 6)
  assert.equal(unbounded.rates.zwg, 2)
})

test('the daily publisher quarantines the zwg and zwl incident shape and stays strict', async () => {
  const pages = newWorld()
  const upstream = JSON.parse(ER_API_TEXT)
  upstream.rates.ZWG = 2
  upstream.rates.ZWL = 2
  pages.routes[ER_API_URL] = JSON.stringify(upstream)
  const run = await publishOnce(pages)
  assert.equal(run.error, undefined, run.error?.stack)
  assert.equal(run.result.status, 'published')
  assert.ok(run.captures.some((issue) => issue.signal === 'fx_rate_anomaly_quarantined'))

  const prior = JSON.parse(pages.branches.get('main').get('archive-years/2026.min.json'))
    .snapshots.find((snapshot) => snapshot.date === PRIOR_DATE)
  const published = JSON.parse(pages.branches.get('main').get('snapshots/base-rates.json'))
  assert.equal(published.rates.zwg, prior.rates.zwg)
  assert.equal(published.rates.zwl, prior.rates.zwl)
  assert.deepEqual(published.quarantinedAnomalies.map(({ code, rejectedUpstreamRate }) => ({ code, rejectedUpstreamRate })), [
    { code: 'zwg', rejectedUpstreamRate: 2 },
    { code: 'zwl', rejectedUpstreamRate: 2 }
  ])
  assert.deepEqual(published.quarantinedStreaks, { zwg: 1, zwl: 1 })
})

test('daily publisher persists quarantine streaks in base-rates.json and escalates on consecutive day 2', async () => {
  const pages = newWorld()
  const day1Upstream = JSON.parse(ER_API_TEXT)
  day1Upstream.rates.ZWG = 2
  day1Upstream.rates.ZWL = 2
  pages.routes[ER_API_URL] = JSON.stringify(day1Upstream)

  const day1 = await publishOnce(pages)
  assert.equal(day1.error, undefined, day1.error?.stack)
  assert.equal(day1.result.status, 'published')

  const publishedDay1 = JSON.parse(pages.branches.get('main').get('snapshots/base-rates.json'))
  assert.deepEqual(publishedDay1.quarantinedStreaks, { zwg: 1, zwl: 1 })

  // Day 2: advance UTC clock and upstream date by 1 day with the same anomalous ZWG/ZWL rates.
  const nextDate = new Date(`${PUBLISH_DATE}T00:00:00Z`)
  nextDate.setUTCDate(nextDate.getUTCDate() + 1)
  const day2Date = nextDate.toISOString().slice(0, 10)
  const day2Upstream = JSON.parse(ER_API_TEXT)
  day2Upstream.time_last_update_utc = nextDate.toUTCString()
  day2Upstream.rates.ZWG = 2
  day2Upstream.rates.ZWL = 2
  pages.routes[ER_API_URL] = JSON.stringify(day2Upstream)

  const day2 = await publishOnce(pages, { now: new Date(`${day2Date}T01:00:00Z`) })
  assert.ok(day2.error, 'Day 2 consecutive quarantine must fail loudly')
  assert.equal(day2.error.code, 'FX_QUARANTINE_ESCALATED')
  assert.match(day2.error.message, /zwg \(day 2\)/)
  assert.ok(day2.captures.some((issue) => issue.signal === 'fx_rate_quarantine_escalated' && issue.level === 'error'))
  // Production remains at Day 1 — nothing published for Day 2.
  assert.equal(JSON.parse(pages.branches.get('main').get('snapshots/base-rates.json')).date, PUBLISH_DATE)
})

test('currscript.js and reconcile.mjs produce identical quarantine decisions', async () => {
  const priorRates = JSON.parse(fs.readFileSync(path.join(ROOT, 'snapshot-archive', `${PRIOR_DATE}.json`), 'utf8')).rates
  priorRates.zwg = 28.9555
  priorRates.zwl = 28.9555
  const upstream = JSON.parse(ER_API_TEXT)
  upstream.time_last_update_utc = 'Fri, 04 Dec 2026 00:02:32 +0000'
  upstream.rates.ZWG = 2
  upstream.rates.ZWL = 2
  const primary = parseErApiSnapshot(upstream)
  const curr = await currscript.fetchReconciledRates({
    publishDate: '2026-12-04',
    fetchPrimary: async () => primary,
    fetchSecondary: async () => null,
    loadPriorTrustedSnapshot: async () => ({ date: PRIOR_DATE, rates: priorRates }),
    loadSameDayCommittedSnapshot: async () => null,
    capture: async () => {},
    warn: () => {}
  })

  const { SnapshotArchive } = await import('../worker/src/fx-publish/build.mjs')
  const { fetchReconciledRates } = await import('../worker/src/fx-publish/reconcile.mjs')
  const worker = await fetchReconciledRates({
    publishDate: '2026-12-04',
    archive: new SnapshotArchive([[PRIOR_DATE, { date: PRIOR_DATE, base: 'eur', rates: priorRates }]]),
    fetchJson: async (url) => {
      if (url === ER_API_URL) return upstream
      throw new Error('secondary unavailable')
    },
    capture: async () => {},
    warn: () => {},
    log: () => {}
  })
  assert.deepEqual(worker.rates, curr.rates)
  assert.deepEqual(worker.reconciliation.quarantinedAnomalies, curr.reconciliation.quarantinedAnomalies)
})

test('an inconsistent published archive publishes nothing', async () => {
  const pages = newWorld()
  const main = pages.branches.get('main')
  const year = JSON.parse(main.get('archive-years/2026.min.json'))
  year.snapshots = year.snapshots.filter((snapshot) => snapshot.date !== '2026-06-01')
  main.set('archive-years/2026.min.json', Buffer.from(JSON.stringify(year)))
  const run = await publishOnce(pages)
  assert.match(run.error.message, /do not match archive-manifest availableDates/)
  assert.deepEqual(run.apiCalls, [])
})

test('the validation port accepts and rejects exactly as validate-package.js', async () => {
  const { validate } = await workerModules()
  const reference = referenceRun()
  const mutations = {
    good: () => {},
    'gross day-over-day jump': (files) => editJson(files, 'snapshots/base-rates.json', (snapshot) => { snapshot.rates.jpy *= 3 }),
    'dropped currency': (files) => {
      editJson(files, 'snapshots/base-rates.json', (snapshot) => { delete snapshot.rates.zar })
      editJson(files, 'currencies.json', (currencies) => { delete currencies.zar })
    },
    'cross-source >5%': (files) => editJson(files, 'snapshots/base-rates.json', (snapshot) => { snapshot.agreement.pairs[0].relDiff = 0.06 }),
    'missing history file': (files) => files.delete('history/30d/usd.json')
  }
  for (const [name, mutate] of Object.entries(mutations)) {
    const files = new Map([...reference.files].map(([file, bytes]) => [file, bytes.toString('utf8')]))
    mutate(files)
    const packageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-publish-validate-'))
    for (const [file, text] of files) {
      fs.mkdirSync(path.dirname(path.join(packageDir, file)), { recursive: true })
      fs.writeFileSync(path.join(packageDir, file), text)
    }
    const node = spawnSync(process.execPath, ['scripts/validate-package.js'], {
      cwd: reference.workDir,
      env: { PATH: process.env.PATH, CURRENCY_PACKAGE_ROOT: packageDir },
      encoding: 'utf8'
    })
    let port
    try {
      port = { ok: true, message: validate.validatePackage({ readText: (file) => files.get(file) }).summary }
    } catch (error) {
      port = { ok: false, message: error.message }
    }
    const original = node.status === 0
      ? { ok: true, message: node.stdout.split('\n').find((line) => line.startsWith('validate-package: OK')) }
      : { ok: false, message: node.stderr.split('\n').find((line) => line.startsWith('Error: ')).slice('Error: '.length) }
    assert.deepEqual(port, original, name)
    assert.equal(original.ok, name === 'good', `${name} should ${name === 'good' ? 'pass' : 'fail'}`)
  }
})

test('publish reports use the daily-publish Sentry tags and log prefix', async () => {
  const { monitoring } = await workerModules()
  const lines = []
  const tags = {}
  let contextValue
  let captured
  const sdk = {
    withScope: (fn) => fn({
      setLevel: () => {},
      setTag: (key, value) => { tags[key] = value },
      setContext: (_key, value) => { contextValue = value }
    }),
    captureException: (error) => { captured = error },
    captureMessage: () => {},
    flush: async () => true
  }
  const reporter = monitoring.createPublishMonitoring({ SENTRY_DSN: 'fake' }, sdk, { writeLine: (level, line) => lines.push([level, line]) })
  await reporter.capture({ signal: 'upstream_fetch_failure', error: new Error('boom'), context: { workflow: 'daily_publish' } })
  assert.equal(captured.message, 'boom')
  assert.deepEqual(tags, {
    surface: 'resplit-currency-api',
    'monitoring.domain': 'fx',
    'monitoring.signal': 'upstream_fetch_failure',
    workflow: 'daily_publish',
    runtime: 'worker'
  })
  assert.equal(contextValue.error, 'boom')
  assert.equal(lines[0][0], 'error')
  assert.match(lines[0][1], /^\[FX_PUBLISH\] \{.*"monitoring.signal":"upstream_fetch_failure"/)
  assert.equal(monitoring.DAILY_PUBLISH_MONITOR_SLUG, 'resplit-currency-api-daily-publish')
})

function editJson(files, file, edit) {
  const value = JSON.parse(files.get(file))
  edit(value)
  files.set(file, JSON.stringify(value, null, '\t'))
}

// @sentry/cloudflare attaches incoming request headers to events and keeps
// `authorization` even with sendDefaultPii=false. The shared allowlist is what
// keeps the bearer out. Drive a real POST /run through Sentry.withSentry; the
// dry run's 29/30 history capture produces an event while the request is in scope.
async function runTriggerThroughSentry(t, optionsFor) {
  const Sentry = await import('@sentry/cloudflare')
  const { createHandler } = await import('../worker/src/fx-publish/handler.mjs')
  const pages = newWorld()
  // Advance to 2026-11-12 over the 2026-11-10 archive (skipping 2026-11-11) so a
  // genuine newly-opened gap triggers a Sentry capture to inspect for scrubbing.
  pages.routes[ER_API_URL] = erApiTextFor(NEXT_DATE)
  const envelopes = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('ingest.sentry.io')) {
      envelopes.push(String(init?.body ?? ''))
      return new Response('{}', { status: 200 })
    }
    return pages.fetch(url, init)
  }
  t.after(() => { globalThis.fetch = realFetch })
  t.mock.timers.enable({ apis: ['Date'], now: new Date(`${NEXT_DATE}T01:00:00.000Z`).getTime() })
  const secret = 'S3CRET-trigger-value-for-test'
  const env = {
    SENTRY_DSN: 'https://public@o0.ingest.sentry.io/1',
    SENTRY_TRACES_RATE: '0',
    FX_PUBLISH_DRY_RUN: '1',
    PUBLISH_TRIGGER_SECRET: secret
  }
  const worker = Sentry.withSentry(optionsFor, createHandler({
    countryJsonText: fs.readFileSync(path.join(ROOT, 'country.json'), 'utf8'),
    skeletonPackage: JSON.parse(fs.readFileSync(path.join(ROOT, 'skeleton-package.json'), 'utf8')),
    fetchImpl: pages.fetch
  }))
  const request = new Request('https://resplit-fx-publish.example.workers.dev/run', {
    method: 'POST',
    headers: { authorization: `Bearer ${secret}`, cookie: `session=${secret}`, 'user-agent': 'fx-publish-probe' }
  })
  const waits = []
  const response = await worker.fetch(request, env, { waitUntil: (promise) => waits.push(promise), passThroughOnException() {} })
  await Promise.allSettled(waits)
  return { response, envelopes, secret }
}

test('a POST /run capture sends no trigger secret or cookie to Sentry (allowlist)', async (t) => {
  const { getSentryWorkerOptions } = await import('../worker/src/monitoring.mjs')
  const { envelopes, secret } = await runTriggerThroughSentry(t, getSentryWorkerOptions)
  const sent = envelopes.join('\n')
  assert.ok(sent.includes('"user-agent":"fx-publish-probe"'), 'the event carries allowlisted request headers')
  assert.equal(sent.includes(secret), false, 'trigger secret reached Sentry')
  assert.equal(/bearer/i.test(sent), false, 'a bearer value reached Sentry')
  assert.equal(/"(authorization|cookie)"/i.test(sent), false, 'a credential header reached Sentry')
})

// missed days are rebuilt from saved upstream responses through the
// same builder, and the history guard inserts missing days without changing
// published ones. Upstream routes are removed from the fake so a backfill
// that reached the live upstream would fail.
const NEXT_DATE = '2026-11-12'
const PRUNED_BY_NEXT_DATE = '2025-10-08'

function erApiTextFor(date) {
  const data = JSON.parse(ER_API_TEXT)
  data.time_last_update_utc = new Date(`${date}T00:02:32Z`).toUTCString().replace('GMT', '+0000')
  return JSON.stringify(data)
}

function savedDay(date, { generatedAt = new Date(`${date}T01:00:00.000Z`), erApiText = erApiTextFor(date), frankfurterText = FRANKFURTER_TEXT } = {}) {
  return { date, generatedAt, erApiText, frankfurterText }
}

function branchSnapshot(pages) {
  return new Map([...pages.branches].map(([branch, files]) => [branch, new Map(files)]))
}

function assertBranchesEqual(actual, expected, label) {
  assert.deepEqual([...actual.keys()].sort(), [...expected.keys()].sort(), `${label} file set`)
  for (const [name, bytes] of expected) assert.ok(actual.get(name).equals(bytes), `${label}: ${name} differs`)
}

const PUBLISH_SLOTS_TEXT = fs.readFileSync(path.join(ROOT, 'wrangler.fx-publish.jsonc'), 'utf8')

// `now` defaults to 12:30 UTC, clear of every hourly daily publish slot.
async function backfillOnce(pages, days, { today = NEXT_DATE, now = new Date(`${today}T12:30:00.000Z`), clock = () => now, publishSlots, dryRun = false, wrapPages = (client) => client } = {}) {
  const { pagesUpload } = await workerModules()
  const { runBackfill, readPublishCronSlots } = await import('../worker/src/fx-publish/backfill.mjs')
  delete pages.routes[ER_API_URL]
  delete pages.routes[FRANKFURTER_URL]
  const captures = []
  const apiCallsBefore = pages.apiCalls.length
  let results
  let error
  try {
    results = await runBackfill({
      days,
      today,
      clock,
      publishSlots: publishSlots === undefined ? readPublishCronSlots(PUBLISH_SLOTS_TEXT) : publishSlots,
      dryRun,
      fetchImpl: pages.fetch,
      assetBaseUrl: ASSET_BASE_URL,
      countryJsonText: fs.readFileSync(path.join(ROOT, 'country.json'), 'utf8'),
      skeletonPackage: JSON.parse(fs.readFileSync(path.join(ROOT, 'skeleton-package.json'), 'utf8')),
      createPages: () => wrapPages(pagesUpload.createPagesClient({
        accountId: 'acct',
        apiToken: 'api-token',
        projectName: 'resplit-currency-api',
        fetchImpl: pages.fetch,
        sleep: async () => {}
      })),
      sleep: async () => {},
      capture: async (issue) => { captures.push(issue) }
    })
  } catch (caught) {
    error = caught
  }
  return { results, error, captures, apiCalls: pages.apiCalls.slice(apiCallsBefore) }
}

// Production published NEXT_DATE by the daily run; PUBLISH_DATE never ran.
// The dated branch for the archive day NEXT_DATE's retention pruned holds
// that day, as real dated branches do.
async function worldMissingPublishDate() {
  const pages = newWorld()
  pages.routes[ER_API_URL] = erApiTextFor(NEXT_DATE)
  const next = await publishOnce(pages, { now: new Date(`${NEXT_DATE}T01:00:00.000Z`) })
  assert.equal(next.error, undefined, next.error?.stack)
  const archiveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-backfill-archive-'))
  writeFixtureArchive(archiveDir)
  const pruned = JSON.parse(fs.readFileSync(path.join(archiveDir, `${PRUNED_BY_NEXT_DATE}.json`), 'utf8'))
  pages.seedBranch(PRUNED_BY_NEXT_DATE, new Map([['snapshots/base-rates.min.json', JSON.stringify(pruned)]]))
  return pages
}

test('backfill rebuilds 2026-11-11 from saved inputs byte-equal to the daily run', async () => {
  const daily = newWorld()
  const dailyRun = await publishOnce(daily)
  assert.equal(dailyRun.result.status, 'published')

  const pages = newWorld()
  const run = await backfillOnce(pages, [savedDay(PUBLISH_DATE, { erApiText: ER_API_TEXT, generatedAt: NOW })])
  assert.equal(run.error, undefined, run.error?.stack)
  assert.deepEqual(run.results.map(({ date, action, status }) => ({ date, action, status })), [
    { date: PUBLISH_DATE, action: 'advance', status: 'published' }
  ])
  assert.deepEqual(run.results[0].deployments.map((deployment) => deployment.branch), [PUBLISH_DATE, 'latest', 'main'])
  const reference = referenceRun()
  for (const branch of [PUBLISH_DATE, 'latest', 'main']) {
    assertBranchesEqual(pages.branches.get(branch), daily.branches.get(branch), `backfill vs daily ${branch}`)
    assertBranchesEqual(pages.branches.get(branch), reference.files, `backfill vs currscript.js ${branch}`)
  }
})

test('backfill refuses a day already published, even with different saved rates', async () => {
  const pages = newWorld()
  assert.equal((await publishOnce(pages)).result.status, 'published')
  const before = branchSnapshot(pages)
  const changed = JSON.parse(ER_API_TEXT)
  changed.rates.JPY *= 1.01
  const run = await backfillOnce(pages, [
    savedDay(PRIOR_DATE),
    savedDay(PUBLISH_DATE, { erApiText: JSON.stringify(changed) })
  ])
  assert.equal(run.error, undefined, run.error?.stack)
  assert.deepEqual(run.results, [
    { date: PRIOR_DATE, action: 'already_published', status: 'already_published' },
    { date: PUBLISH_DATE, action: 'already_published', status: 'already_published' }
  ])
  assert.deepEqual(run.apiCalls, [])
  for (const [branch, files] of before) assertBranchesEqual(pages.branches.get(branch), files, branch)
})

test('backfill inserts a missing day behind production; the next daily run carries it into the archive', async () => {
  const daily = newWorld()
  assert.equal((await publishOnce(daily)).result.status, 'published')

  const pages = await worldMissingPublishDate()
  const production = new Map(pages.branches.get('main'))
  const latest = new Map(pages.branches.get('latest'))
  const insert = await backfillOnce(pages, [savedDay(PUBLISH_DATE, { erApiText: ER_API_TEXT, generatedAt: NOW })])
  assert.equal(insert.error, undefined, insert.error?.stack)
  assert.deepEqual(insert.results.map(({ action, status }) => [action, status]), [['insert', 'published']])
  assert.deepEqual(insert.results[0].deployments.map((deployment) => deployment.branch), [PUBLISH_DATE])
  assertBranchesEqual(pages.branches.get(PUBLISH_DATE), daily.branches.get(PUBLISH_DATE), 'inserted day vs daily run')
  assertBranchesEqual(pages.branches.get('main'), production, 'production untouched')
  assertBranchesEqual(pages.branches.get('latest'), latest, 'latest untouched')

  const rerun = await backfillOnce(pages, [savedDay(PUBLISH_DATE, { erApiText: ER_API_TEXT, generatedAt: NOW })])
  assert.deepEqual(rerun.results.map(({ action }) => action), ['already_published'])
  assert.deepEqual(rerun.apiCalls, [])

  const previousArchive = JSON.parse(production.get('archive-years/2026.min.json')).snapshots
  pages.routes[ER_API_URL] = erApiTextFor('2026-11-13')
  pages.routes[FRANKFURTER_URL] = FRANKFURTER_TEXT
  const nextDay = await publishOnce(pages, { now: new Date('2026-11-13T01:00:00.000Z') })
  assert.equal(nextDay.error, undefined, nextDay.error?.stack)
  const archive = JSON.parse(pages.branches.get('main').get('archive-years/2026.min.json')).snapshots
  const inserted = archive.find((snapshot) => snapshot.date === PUBLISH_DATE)
  assert.deepEqual(inserted.rates, JSON.parse(daily.branches.get(PUBLISH_DATE).get('snapshots/base-rates.min.json')).rates)
  for (const snapshot of previousArchive) {
    assert.deepEqual(archive.find((entry) => entry.date === snapshot.date), snapshot, `${snapshot.date} changed`)
  }
})

test('backfill applies days in date order, and a second run changes nothing', async () => {
  const pages = newWorld()
  const days = [savedDay(NEXT_DATE), savedDay(PUBLISH_DATE)]
  const first = await backfillOnce(pages, days)
  assert.equal(first.error, undefined, first.error?.stack)
  assert.deepEqual(first.results.map(({ date, action, status }) => [date, action, status]), [
    [PUBLISH_DATE, 'advance', 'published'],
    [NEXT_DATE, 'advance', 'published']
  ])
  const deployedBranches = first.apiCalls.filter((call) => call.startsWith('POST') && call.endsWith('/deployments')).length
  assert.equal(deployedBranches, 6)
  assert.deepEqual(first.results.flatMap((result) => result.deployments.map((deployment) => deployment.branch)), [
    PUBLISH_DATE, 'latest', 'main', NEXT_DATE, 'latest', 'main'
  ])
  const manifest = JSON.parse(pages.branches.get('main').get('archive-manifest.min.json'))
  assert.equal(manifest.latestDate, NEXT_DATE)
  assert.deepEqual(manifest.availableDates.slice(-3), [PRIOR_DATE, PUBLISH_DATE, NEXT_DATE])

  const before = branchSnapshot(pages)
  const second = await backfillOnce(pages, days)
  assert.equal(second.error, undefined, second.error?.stack)
  assert.deepEqual(second.results.map(({ action }) => action), ['already_published', 'already_published'])
  assert.deepEqual(second.apiCalls, [])
  assert.deepEqual([...pages.branches.keys()].sort(), [...before.keys()].sort())
  for (const [branch, files] of before) assertBranchesEqual(pages.branches.get(branch), files, branch)
})

test('backfill refuses a missing or unreadable saved body before building, and accepts a lagging Frankfurter', async () => {
  const lagging = JSON.parse(FRANKFURTER_TEXT)
  lagging.date = '2026-11-09'
  const refused = {
    'empty frankfurter.json': { frankfurterText: '' },
    'HTML frankfurter.json': { frankfurterText: '<html>502 Bad Gateway</html>' },
    'frankfurter.json without rates': { frankfurterText: JSON.stringify({ message: 'rate limited' }) },
    'empty er-api.json': { erApiText: '' },
    'truncated er-api.json': { erApiText: ER_API_TEXT.slice(0, 200) }
  }
  for (const [name, saved] of Object.entries(refused)) {
    const pages = newWorld()
    const before = branchSnapshot(pages)
    const run = await backfillOnce(pages, [savedDay(PUBLISH_DATE, saved)])
    assert.match(run.error?.message ?? '', /refusing backfill/, name)
    assert.deepEqual(run.apiCalls, [], name)
    for (const [branch, files] of before) assertBranchesEqual(pages.branches.get(branch), files, `${name} ${branch}`)
  }

  const weekend = await backfillOnce(newWorld(), [savedDay(PUBLISH_DATE, { frankfurterText: JSON.stringify(lagging) })])
  assert.equal(weekend.error, undefined, weekend.error?.stack)
  assert.equal(weekend.results[0].status, 'published')
  assert.equal(weekend.captures.some((issue) => issue.signal === 'fx_secondary_source_unavailable'), false)
})

test('backfill never rolls production back when a daily run publishes a newer day mid-backfill', async () => {
  const pages = newWorld()
  let interleaved = null
  // The daily run for NEXT_DATE lands after the backfill decided to advance
  // PUBLISH_DATE (production was 2026-11-10) and before its first deploy.
  const wrapPages = (client) => ({
    ...client,
    async createDeployment(input) {
      if (input.branch === PUBLISH_DATE && !interleaved) {
        pages.routes[ER_API_URL] = erApiTextFor(NEXT_DATE)
        pages.routes[FRANKFURTER_URL] = FRANKFURTER_TEXT
        interleaved = await publishOnce(pages, { now: new Date(`${NEXT_DATE}T01:00:00.000Z`) })
      }
      return client.createDeployment(input)
    }
  })
  const run = await backfillOnce(pages, [savedDay(PUBLISH_DATE)], { wrapPages })
  assert.equal(interleaved.error, undefined, interleaved.error?.stack)
  assert.equal(interleaved.result.status, 'published')
  assert.match(run.error?.message ?? '', /Published state moved while backfilling 2026-11-11 \(production=2026-11-12 latest=2026-11-12\); refusing/)
  const deploys = (calls) => calls.filter((call) => call.startsWith('POST') && call.endsWith('/deployments')).length
  assert.equal(deploys(run.apiCalls) - deploys(interleaved.apiCalls), 1, 'the backfill deployed only the dated branch')
  for (const branch of ['main', 'latest']) {
    assert.equal(JSON.parse(pages.branches.get(branch).get('meta.min.json')).latestDate, NEXT_DATE, `${branch} stays on the newer day`)
  }
  assert.equal(JSON.parse(pages.branches.get(PUBLISH_DATE).get('meta.min.json')).latestDate, PUBLISH_DATE)

  // The missed day is now an insert: older than production, dated branch live.
  const rerun = await backfillOnce(pages, [savedDay(PUBLISH_DATE)])
  assert.deepEqual(rerun.results.map(({ action }) => action), ['already_published'])
  assert.deepEqual(rerun.apiCalls, [])
})

test('backfill re-checks published dates right before production', async (t) => {
  for (const movedDate of [PUBLISH_DATE, NEXT_DATE]) {
    await t.test(`production moves to ${movedDate} after latest deploys`, async () => {
      const advanced = newWorld()
      advanced.routes[ER_API_URL] = erApiTextFor(movedDate)
      const daily = await publishOnce(advanced, { now: new Date(`${movedDate}T01:00:00.000Z`) })
      assert.equal(daily.error, undefined, daily.error?.stack)
      assert.equal(daily.result.status, 'published')
      const production = new Map(advanced.branches.get('main'))

      const pages = newWorld()
      assert.equal(JSON.parse(pages.branches.get('main').get('meta.min.json')).latestDate, PRIOR_DATE)
      const deployedBranches = []
      const wrapPages = (client) => ({
        ...client,
        async createDeployment(input) {
          deployedBranches.push(input.branch)
          const deployment = await client.createDeployment(input)
          // The first host re-check passed while production was behind.
          // Make the daily package live only after `latest` deploys, outside
          // every cron window and with no foreign deployment in progress.
          if (input.branch === 'latest') pages.seedBranch('main', production)
          return deployment
        }
      })
      const run = await backfillOnce(pages, [savedDay(PUBLISH_DATE)], { wrapPages })
      assert.deepEqual(deployedBranches, [PUBLISH_DATE, 'latest'], 'the backfill must stop before deploying production')
      assert.match(run.error?.message ?? '', new RegExp(`Published state moved while backfilling ${PUBLISH_DATE} \\(production=${movedDate} latest=${PUBLISH_DATE}\\); refusing`))
      assertBranchesEqual(pages.branches.get('main'), production, `production stays on ${movedDate}`)
    })
  }
})

test('backfill fails closed: a future day or a dry run writes nothing', async () => {
  const future = await backfillOnce(newWorld(), [savedDay('2026-11-13')])
  assert.match(future.error.message, /after today/)
  assert.deepEqual(future.apiCalls, [])

  const dry = newWorld()
  const before = branchSnapshot(dry)
  const run = await backfillOnce(dry, [savedDay(PUBLISH_DATE), savedDay(NEXT_DATE)], { dryRun: true })
  assert.equal(run.error, undefined, run.error?.stack)
  assert.deepEqual(run.results.map(({ action, status }) => [action, status]), [['advance', 'dry_run'], ['advance', 'dry_run']])
  assert.deepEqual(run.apiCalls, [])
  for (const [branch, files] of before) assertBranchesEqual(dry.branches.get(branch), files, branch)
})

// The publish slots come from wrangler.fx-publish.jsonc, the config the
// cron deploys from, so the guard and the schedule cannot drift apart.
test('backfill reads the daily publish slots from the cron config', async () => {
  const { readPublishCronSlots } = await import('../worker/src/fx-publish/backfill.mjs')
  const expectedHourly = Array.from({ length: 23 }, (_, index) => (index + 1) * 60)
  assert.deepEqual(readPublishCronSlots(PUBLISH_SLOTS_TEXT), expectedHourly)
  assert.deepEqual(readPublishCronSlots('{ // a\n "url": "https://x//y", /* b */ "triggers": { "crons": ["5 0 * * *"] } }'), [5])
  assert.deepEqual(readPublishCronSlots('{ "triggers": { "crons": ["0 1,3 * * *"] } }'), [60, 180])
  assert.deepEqual(readPublishCronSlots('{ "triggers": { "crons": ["0 1-23 * * *"] } }'), expectedHourly)
  assert.deepEqual(readPublishCronSlots('{ "triggers": { "crons": ["30 1,3-5 * * *"] } }'), [90, 210, 270, 330])
  for (const invalid of [
    '*/30 * * * *',
    '0 * * * *',
    '0 1-23/2 * * *',
    '0 23-1 * * *',
    '0 24 * * *',
    '60 1 * * *',
    '0 1,,3 * * *',
    '0 1-23 * * 1'
  ]) {
    assert.throws(() => readPublishCronSlots(`{ "triggers": { "crons": ["${invalid}"] } }`), /not a daily/, invalid)
  }
  assert.throws(() => readPublishCronSlots('{ "triggers": { "crons": [] } }'), /no triggers.crons/)
})

test('backfill --publish refuses to start within 15 minutes of each daily publish slot', async () => {
  const { CRON_WINDOW_MINUTES, assertOutsidePublishWindows, readPublishCronSlots } = await import('../worker/src/fx-publish/backfill.mjs')
  assert.equal(CRON_WINDOW_MINUTES, 15)
  const slots = readPublishCronSlots(PUBLISH_SLOTS_TEXT)
  const at = (slot, offsetSeconds) => new Date(Date.parse(`${NEXT_DATE}T00:00:00.000Z`) + slot * 60_000 + offsetSeconds * 1000)
  const marginSeconds = CRON_WINDOW_MINUTES * 60
  // Verify the window guard across every slot in wrangler.fx-publish.jsonc.
  for (const slot of slots) {
    const safe = at(slot, marginSeconds).toISOString()
    for (const offset of [-(marginSeconds - 1), -600, 0, 600, marginSeconds - 1]) {
      assert.throws(
        () => assertOutsidePublishWindows({ now: at(slot, offset), slots }),
        (error) => error.message.endsWith(`Next safe start: ${safe}.`) && !error.message.includes('\n'),
        `${at(slot, offset).toISOString()}`
      )
    }
    for (const offset of [-marginSeconds, marginSeconds]) {
      assertOutsidePublishWindows({ now: at(slot, offset), slots })
    }
  }
  // Exercise the full backfill integration at the first, midday, and last slots.
  const sampleSlots = [slots[0], slots[Math.floor(slots.length / 2)], slots[slots.length - 1]]
  for (const slot of sampleSlots) {
    const safe = at(slot, marginSeconds).toISOString()
    for (const offset of [-(marginSeconds - 1), 0, marginSeconds - 1]) {
      const pages = newWorld()
      const before = branchSnapshot(pages)
      const run = await backfillOnce(pages, [savedDay(PUBLISH_DATE)], { now: at(slot, offset) })
      const label = `${at(slot, offset).toISOString()}`
      assert.match(run.error?.message ?? '', /^Refusing to publish at .*: within 15 minutes of the \d\d:\d\d UTC daily publish\. Next safe start: /, label)
      assert.ok(run.error.message.endsWith(`Next safe start: ${safe}.`), `${label}: ${run.error.message}`)
      assert.equal(run.error.message.includes('\n'), false)
      assert.deepEqual(run.apiCalls, [], `${label}: no Cloudflare calls`)
      for (const [branch, files] of before) assertBranchesEqual(pages.branches.get(branch), files, branch)
    }
    for (const offset of [-marginSeconds, marginSeconds]) {
      const run = await backfillOnce(newWorld(), [savedDay(PRIOR_DATE)], { now: at(slot, offset) })
      assert.equal(run.error, undefined, `${at(slot, offset).toISOString()}: ${run.error?.message}`)
      assert.deepEqual(run.results.map(({ status }) => status), ['already_published'])
    }
  }
  // A dry run writes nothing, so it is allowed at a slot.
  const dry = await backfillOnce(newWorld(), [savedDay(PRIOR_DATE)], { now: at(slots[0], 0), dryRun: true })
  assert.equal(dry.error, undefined, dry.error?.stack)
})

test('the publish window wraps midnight and names the first time clear of every slot', async () => {
  const { assertOutsidePublishWindows } = await import('../worker/src/fx-publish/backfill.mjs')
  assert.throws(
    () => assertOutsidePublishWindows({ now: new Date('2026-11-11T23:55:00.000Z'), slots: [5] }),
    /the 00:05 UTC daily publish\. Next safe start: 2026-11-12T00:20:00\.000Z\.$/
  )
  assert.throws(
    () => assertOutsidePublishWindows({ now: new Date('2026-11-12T01:02:00.000Z'), slots: [60, 75] }),
    /Next safe start: 2026-11-12T01:30:00\.000Z\.$/
  )
  assertOutsidePublishWindows({ now: new Date('2026-11-11T23:50:00.000Z'), slots: [5] })
})

test('a backfill that drifts into a publish slot stops before latest and production', async () => {
  const { readPublishCronSlots } = await import('../worker/src/fx-publish/backfill.mjs')
  const [slot] = readPublishCronSlots(PUBLISH_SLOTS_TEXT)
  const pages = newWorld()
  let now = new Date(`${NEXT_DATE}T12:30:00.000Z`)
  const wrapPages = (client) => ({
    ...client,
    async createDeployment(input) {
      const deployment = await client.createDeployment(input)
      if (input.branch === PUBLISH_DATE) now = new Date(Date.parse(`${NEXT_DATE}T00:00:00.000Z`) + slot * 60_000)
      return deployment
    }
  })
  const run = await backfillOnce(pages, [savedDay(PUBLISH_DATE)], { clock: () => now, wrapPages })
  assert.match(run.error?.message ?? '', /^Refusing to publish at /)
  assert.deepEqual(run.apiCalls.filter((call) => call.startsWith('POST') && call.endsWith('/deployments')).length, 1)
  for (const branch of ['main', 'latest']) {
    assert.equal(JSON.parse(pages.branches.get(branch).get('meta.min.json')).latestDate, PRIOR_DATE, `${branch} unchanged`)
  }
})

test('a backfill refuses latest and production while another Pages deployment is in progress', async () => {
  const pages = newWorld()
  pages.deployments.push({ id: 'dep-cron', environment: 'production', latest_stage: { name: 'deploy', status: 'active' } })
  const run = await backfillOnce(pages, [savedDay(PUBLISH_DATE)])
  assert.match(run.error?.message ?? '', /Pages deployment dep-cron \(production, stage deploy active\) is still in progress; refusing/)
  assert.equal(run.apiCalls.filter((call) => call.startsWith('POST') && call.endsWith('/deployments')).length, 1, 'dated branch only')
  for (const branch of ['main', 'latest']) {
    assert.equal(JSON.parse(pages.branches.get(branch).get('meta.min.json')).latestDate, PRIOR_DATE, `${branch} unchanged`)
  }

  // Once it finishes, the rerun completes the day as an advance.
  pages.deployments.find((deployment) => deployment.id === 'dep-cron').latest_stage.status = 'success'
  const rerun = await backfillOnce(pages, [savedDay(PUBLISH_DATE)])
  assert.equal(rerun.error, undefined, rerun.error?.stack)
  assert.deepEqual(rerun.results.map(({ action, status }) => [action, status]), [['advance', 'published']])
})

const postedDeployments = (calls) => calls.filter((call) => call.startsWith('POST') && call.endsWith('/deployments')).length

test('a backfill that drifts into a publish slot while uploading makes no deployment, and that slot publishes', async () => {
  const { readPublishCronSlots } = await import('../worker/src/fx-publish/backfill.mjs')
  const [slot] = readPublishCronSlots(PUBLISH_SLOTS_TEXT)
  const slotTime = new Date(Date.parse(`${NEXT_DATE}T00:00:00.000Z`) + slot * 60_000)
  const pages = newWorld()
  let now = new Date(slotTime.getTime() - 16 * 60_000)
  const wrapPages = (client) => ({
    ...client,
    async upsertHashes(hashes) {
      await client.upsertHashes(hashes)
      now = new Date(slotTime.getTime() - 12 * 60_000)
    }
  })
  const run = await backfillOnce(pages, [savedDay(PUBLISH_DATE)], { clock: () => now, wrapPages })
  assert.match(run.error?.message ?? '', /^Refusing to publish at .*Next safe start: /)
  assert.ok(run.apiCalls.some((call) => call.endsWith('/upsert-hashes')), 'upload started before drifting into the window')
  assert.equal(postedDeployments(run.apiCalls), 0, 'no deployment once the clock is inside the window')
  assert.equal(pages.branches.has(PUBLISH_DATE), false)

  // Nothing is left ahead of production, so the slot's daily run publishes.
  pages.routes[ER_API_URL] = erApiTextFor(NEXT_DATE)
  pages.routes[FRANKFURTER_URL] = FRANKFURTER_TEXT
  const daily = await publishOnce(pages, { now: slotTime })
  assert.equal(daily.error, undefined, daily.error?.stack)
  assert.equal(daily.result.status, 'published')
  for (const branch of ['main', 'latest']) {
    assert.equal(JSON.parse(pages.branches.get(branch).get('meta.min.json')).latestDate, NEXT_DATE, `${branch} on today`)
  }
})

test('the re-checks also run right before production', async () => {
  const { readPublishCronSlots } = await import('../worker/src/fx-publish/backfill.mjs')
  const [slot] = readPublishCronSlots(PUBLISH_SLOTS_TEXT)
  const afterLatest = (onLatest) => (client) => ({
    ...client,
    async createDeployment(input) {
      const deployment = await client.createDeployment(input)
      if (input.branch === 'latest') onLatest()
      return deployment
    }
  })

  // The clock crosses into a slot after `latest`.
  const drifted = newWorld()
  let now = new Date(`${NEXT_DATE}T12:30:00.000Z`)
  const run = await backfillOnce(drifted, [savedDay(PUBLISH_DATE)], {
    clock: () => now,
    wrapPages: afterLatest(() => { now = new Date(Date.parse(`${NEXT_DATE}T00:00:00.000Z`) + slot * 60_000) })
  })
  assert.match(run.error?.message ?? '', /^Refusing to publish at /)
  assert.equal(postedDeployments(run.apiCalls), 2, 'dated branch and latest, not production')
  assert.equal(JSON.parse(drifted.branches.get('main').get('meta.min.json')).latestDate, PRIOR_DATE)

  // Another deployment starts after `latest`.
  const busy = newWorld()
  const busyRun = await backfillOnce(busy, [savedDay(PUBLISH_DATE)], {
    wrapPages: afterLatest(() => { busy.deployments.unshift({ id: 'dep-cron', environment: 'production', latest_stage: { name: 'deploy', status: 'active' } }) })
  })
  assert.match(busyRun.error?.message ?? '', /Pages deployment dep-cron .* is still in progress/)
  assert.equal(postedDeployments(busyRun.apiCalls), 2, 'dated branch and latest, not production')
  assert.equal(JSON.parse(busy.branches.get('main').get('meta.min.json')).latestDate, PRIOR_DATE)
})

test('publishing a backfill needs the daily publish slots', async () => {
  for (const publishSlots of [null, []]) {
    const pages = newWorld()
    const run = await backfillOnce(pages, [savedDay(PUBLISH_DATE)], { publishSlots })
    assert.match(run.error?.message ?? '', /needs the daily publish slots/, JSON.stringify(publishSlots))
    assert.deepEqual(run.apiCalls, [])
  }
  const dry = await backfillOnce(newWorld(), [savedDay(PRIOR_DATE)], { publishSlots: null, dryRun: true })
  assert.equal(dry.error, undefined, dry.error?.stack)
})

test('dated response cannot relabel the previous day', async () => {
  const pages = newWorld()
  const missing = '2026-10-29'
  const wrongDay = '2026-10-28'
  let divergentUsd = null
  let genuineOct29Rates = null

  for (const branch of ['main', 'latest']) {
    const files = pages.branches.get(branch)
    const years = JSON.parse(files.get('archive-years/2026.min.json'))
    const manifest = JSON.parse(files.get('archive-manifest.min.json'))
    const wrong = years.snapshots.find((record) => record.date === wrongDay)
    const actualMissing = years.snapshots.find((record) => record.date === missing)
    assert.ok(wrong)
    assert.ok(actualMissing)
    genuineOct29Rates = actualMissing.rates
    const divergentRates = { ...wrong.rates, usd: Number((wrong.rates.usd * 1.07).toFixed(6)) }
    divergentUsd = divergentRates.usd
    years.snapshots = years.snapshots.filter((record) => record.date !== missing)
    manifest.availableDates = manifest.availableDates.filter((date) => date !== missing)
    files.set('archive-years/2026.min.json', Buffer.from(JSON.stringify(years)))
    files.set('archive-manifest.min.json', Buffer.from(JSON.stringify(manifest)))
    pages.seedBranch(missing, new Map([
      ['snapshots/base-rates.min.json', JSON.stringify({ base: 'eur', date: wrongDay, rates: divergentRates })]
    ]))
  }

  const published = await publishOnce(pages)
  assert.equal(published.error, undefined, published.error?.stack)
  assert.equal(published.result.status, 'published')

  for (const branch of ['main', 'latest', PUBLISH_DATE]) {
    const files = pages.branches.get(branch)
    const archive = JSON.parse(files.get('archive-years/2026.min.json'))
    const manifest = JSON.parse(files.get('archive-manifest.min.json'))
    const historyUsd = JSON.parse(files.get('history/30d/usd.min.json'))
    assert.equal(
      archive.snapshots.some((record) => record.date === missing),
      false,
      `${branch}: October 29 was invented from the October 28 response`
    )
    assert.equal(manifest.availableDates.includes(missing), false, `${branch}: manifest must truthfully omit ${missing}`)
    assert.equal(files.has(`archive/${missing}.min.json`), false, `${branch}: per-day archive file must not exist`)
    assert.equal(historyUsd.points.some((point) => point.date === missing), false, `${branch}: 30d history must omit ${missing}`)
    assert.equal(
      archive.snapshots.some((record) => record.rates.usd === divergentUsd),
      false,
      `${branch}: divergent Oct 28 rate leaked into archive`
    )
  }

  // Valid control: a dated host serving a genuine 2026-10-29 body IS recovered intact.
  const control = newWorld()
  for (const branch of ['main', 'latest']) {
    const files = control.branches.get(branch)
    const years = JSON.parse(files.get('archive-years/2026.min.json'))
    const manifest = JSON.parse(files.get('archive-manifest.min.json'))
    years.snapshots = years.snapshots.filter((record) => record.date !== missing)
    manifest.availableDates = manifest.availableDates.filter((date) => date !== missing)
    files.set('archive-years/2026.min.json', Buffer.from(JSON.stringify(years)))
    files.set('archive-manifest.min.json', Buffer.from(JSON.stringify(manifest)))
  }
  control.seedBranch(missing, new Map([
    ['snapshots/base-rates.min.json', JSON.stringify({ base: 'eur', date: missing, rates: genuineOct29Rates })]
  ]))
  const controlRun = await publishOnce(control)
  assert.equal(controlRun.error, undefined, controlRun.error?.stack)
  const controlArchive = JSON.parse(control.branches.get('main').get('archive-years/2026.min.json'))
  const recovered = controlArchive.snapshots.find((record) => record.date === missing)
  assert.ok(recovered, 'valid control should recover genuine October 29 dated host')
  assert.deepEqual(recovered.rates, genuineOct29Rates)
})

test('racing daily promotion preserves actual backfill rates', async () => {
  const pages = newWorld()
  pages.routes[ER_API_URL] = erApiTextFor(NEXT_DATE)
  const api = pages.api.bind(pages)

  // Deterministic async barriers (zero clock sleeps): pause daily right at
  // check-missing after it read the old archive (lacking PUBLISH_DATE).
  let signalDailyPaused
  const dailyPaused = new Promise((resolve) => { signalDailyPaused = resolve })
  let releaseDaily
  const allowDailyResume = new Promise((resolve) => { releaseDaily = resolve })
  let intercepted = false

  pages.api = async (url, init) => {
    if (!intercepted && url.pathname.endsWith('/check-missing')) {
      intercepted = true
      signalDailyPaused()
      await allowDailyResume
    }
    return api(url, init)
  }

  const dailyPromise = publishOnce(pages, { now: new Date(`${NEXT_DATE}T01:00:00.000Z`) })
  await dailyPaused

  // While daily is paused with its stale archive, run a real backfill advance
  // through full promotion onto production.
  const saved = await backfillOnce(pages, [savedDay(PUBLISH_DATE, { erApiText: ER_API_TEXT, generatedAt: NOW })])
  assert.equal(saved.error, undefined, saved.error?.stack)
  assert.equal(saved.results[0].action, 'advance')
  const restored = JSON.parse(pages.branches.get('main').get('archive-years/2026.min.json'))
    .snapshots.find((day) => day.date === PUBLISH_DATE)
  assert.ok(restored, 'backfill was not actually visible on production')
  const recoveredRates = restored.rates

  // Release the daily writer; it must not erase PUBLISH_DATE from production.
  releaseDaily()
  const daily = await dailyPromise
  const afterRefusal = JSON.parse(pages.branches.get('main').get('archive-years/2026.min.json')).snapshots
  const stillPreserved = afterRefusal.find((day) => day.date === PUBLISH_DATE)
  assert.ok(stillPreserved, 'the daily writer erased the day already published by a real backfill')
  assert.deepEqual(stillPreserved.rates, recoveredRates)
  assert.ok(daily.error, 'daily run with stale archive must refuse to overwrite concurrent backfill promotion')
  assert.match(daily.error.message, /Production archive changed during publish/)

  // Next hourly daily run reads the updated archive (containing PUBLISH_DATE)
  // and promotes NEXT_DATE with both days intact.
  pages.routes[ER_API_URL] = erApiTextFor(NEXT_DATE)
  pages.routes[FRANKFURTER_URL] = FRANKFURTER_TEXT
  const retry = await publishOnce(pages, { now: new Date(`${NEXT_DATE}T02:00:00.000Z`) })
  assert.equal(retry.error, undefined, retry.error?.stack)
  assert.equal(retry.result.status, 'published')

  // Reopen the final store strictly through published HTTP endpoints and prove
  // both PUBLISH_DATE's full rate map and NEXT_DATE survive on every host.
  const fetchPublishedJson = async (url) => {
    const response = await pages.fetch(url)
    assert.equal(response.status, 200, `expected 200 for ${url}`)
    return response.json()
  }
  const prodManifest = await fetchPublishedJson(`${ASSET_BASE_URL}/archive-manifest.min.json`)
  const prodYear = await fetchPublishedJson(`${ASSET_BASE_URL}/archive-years/2026.min.json`)
  const prodMeta = await fetchPublishedJson(`${ASSET_BASE_URL}/meta.min.json`)
  const prodBase = await fetchPublishedJson(`${ASSET_BASE_URL}/snapshots/base-rates.min.json`)
  const prodUsd = await fetchPublishedJson(`${ASSET_BASE_URL}/latest/usd.json`)
  const latestMeta = await fetchPublishedJson(`https://latest.${PAGES_HOST}/meta.min.json`)
  const nextDatedBase = await fetchPublishedJson(`https://${NEXT_DATE}.${PAGES_HOST}/snapshots/base-rates.min.json`)
  const priorDatedBase = await fetchPublishedJson(`https://${PUBLISH_DATE}.${PAGES_HOST}/snapshots/base-rates.min.json`)

  assert.equal(prodMeta.latestDate, NEXT_DATE)
  assert.equal(latestMeta.latestDate, NEXT_DATE)
  assert.equal(prodManifest.latestDate, NEXT_DATE)
  assert.ok(prodManifest.availableDates.includes(PUBLISH_DATE))
  assert.ok(prodManifest.availableDates.includes(NEXT_DATE))
  assert.equal(prodUsd.date, NEXT_DATE)
  assert.ok(prodUsd.rates.eur > 0)

  const finalRecovered = prodYear.snapshots.find((day) => day.date === PUBLISH_DATE)
  const finalNext = prodYear.snapshots.find((day) => day.date === NEXT_DATE)
  assert.ok(finalRecovered, 'recovered backfill day survived into final published archive')
  assert.ok(finalNext, 'new daily day survived into final published archive')
  assert.deepEqual(finalRecovered.rates, recoveredRates)
  assert.deepEqual(priorDatedBase.rates, recoveredRates)
  assert.deepEqual(finalNext.rates, prodBase.rates)
  assert.deepEqual(nextDatedBase.rates, prodBase.rates)

  // Repeat run is a clean no-op with zero Pages API calls and unchanged state.
  const beforeRepeat = branchSnapshot(pages)
  const repeat = await publishOnce(pages, { now: new Date(`${NEXT_DATE}T03:00:00.000Z`) })
  assert.equal(repeat.error, undefined, repeat.error?.stack)
  assert.deepEqual(repeat.result, { status: 'already_published', publishDate: NEXT_DATE })
  assert.deepEqual(repeat.apiCalls, [])
  for (const [branch, files] of beforeRepeat) assertBranchesEqual(pages.branches.get(branch), files, `repeat ${branch}`)
})

test('an older backfill cannot roll back an acknowledged daily publish', async () => {
  const pages = newWorld()
  pages.routes[ER_API_URL] = erApiTextFor(NEXT_DATE)
  let reachedUpload
  let resumeDaily
  const dailyAtUpload = new Promise((resolve) => { reachedUpload = resolve })
  const canUpload = new Promise((resolve) => { resumeDaily = resolve })
  const api = pages.api.bind(pages)
  pages.api = async (url, init) => {
    if (url.pathname.endsWith('/check-missing')) {
      pages.api = api
      reachedUpload()
      await canUpload
    }
    return api(url, init)
  }

  const daily = publishOnce(pages, { now: new Date(`${NEXT_DATE}T12:30:00Z`) })
  await Promise.race([dailyAtUpload, daily.then(() => assert.fail('daily never reached the upload'))])
  let manifestBeforeBackfill
  const recovery = await backfillOnce(pages, [savedDay(PUBLISH_DATE)], {
    wrapPages: (client) => ({
      ...client,
      async createDeployment(input) {
        if (input.branch === 'main') {
          // The backfill has finished its checks. Its production request arrives last.
          resumeDaily()
          const newer = await daily
          if (newer.result?.status === 'published') {
            manifestBeforeBackfill = await (await pages.fetch(`${ASSET_BASE_URL}/archive-manifest.min.json`)).json()
          }
        }
        return client.createDeployment(input)
      }
    })
  })
  resumeDaily()
  const newer = await daily
  const manifest = await (await pages.fetch(`${ASSET_BASE_URL}/archive-manifest.min.json`)).json()
  if (manifestBeforeBackfill) {
    assert.equal(manifestBeforeBackfill.latestDate, NEXT_DATE)
    assert.ok(manifestBeforeBackfill.availableDates.includes(NEXT_DATE))
  }
  if (newer.result?.status === 'published') {
    assert.equal(manifest.latestDate, NEXT_DATE, 'backfill rolled back an acknowledged production day')
    assert.ok(manifest.availableDates.includes(NEXT_DATE), 'acknowledged day disappeared from the archive')
  } else {
    // A writer can safely decline to promote. The winning backfill must still be readable.
    assert.ok(newer.error)
    assert.equal(recovery.error, undefined, recovery.error?.stack)
    assert.equal(manifest.latestDate, PUBLISH_DATE)
    assert.ok(manifest.availableDates.includes(PUBLISH_DATE))
  }
})

// The old alias is accepted but has not propagated. The old production POST
// is already in flight, outside the reach of any further client-side check.
for (const olderWriter of ['backfill', 'daily']) {
  test(`an in-flight ${olderWriter} request cannot erase a readable production day`, async () => {
    const pages = newWorld()
    const api = pages.api.bind(pages)
    const oldRequestInFlight = Promise.withResolvers()
    const deliverOldRequest = Promise.withResolvers()
    let nextUpload
    let sequence = 0

    pages.api = async (url, init) => {
      if (nextUpload && url.pathname.endsWith('/check-missing')) {
        const gate = nextUpload
        nextUpload = undefined
        gate.reached.resolve()
        await gate.resume.promise
      }
      if (init.method !== 'POST' || !url.pathname.endsWith('/deployments')) return api(url, init)

      const isOlderDay = init.body.get('commit_message').includes(PUBLISH_DATE)
      const branch = init.body.get('branch')
      if (isOlderDay && branch === 'main') {
        oldRequestInFlight.resolve()
        await deliverOldRequest.promise
      }
      pages.acceptWithoutServing = isOlderDay && branch === 'latest'
      let response
      try {
        response = await api(url, init)
      } finally {
        pages.acceptWithoutServing = false
      }
      if (!response.ok) return response
      // Each accepted deployment has its own ID, including repeats to a branch.
      const payload = await response.json()
      const id = `deployment-${++sequence}`
      pages.deployments[0].id = id
      payload.result.id = id
      return Response.json(payload)
    }

    async function startDailyAtUpload(now) {
      const gate = { reached: Promise.withResolvers(), resume: Promise.withResolvers() }
      nextUpload = gate
      const outcome = publishOnce(pages, { now })
      await Promise.race([gate.reached.promise, outcome.then(() => assert.fail('daily never reached upload'))])
      return { outcome, resume: gate.resume.resolve }
    }

    const readManifest = async () => (await pages.fetch(`${ASSET_BASE_URL}/archive-manifest.min.json`)).json()
    // Two manual daily invocations may start on opposite sides of UTC midnight.
    let olderDaily
    if (olderWriter === 'daily') {
      olderDaily = await startDailyAtUpload(new Date(`${PUBLISH_DATE}T23:59:58Z`))
    }
    const now = new Date(`${NEXT_DATE}T${olderDaily ? '00:00:01' : '12:30:00'}Z`)
    pages.routes[ER_API_URL] = erApiTextFor(NEXT_DATE)
    const newer = await startDailyAtUpload(now)
    const older = olderDaily ? olderDaily.outcome : backfillOnce(pages, [savedDay(PUBLISH_DATE)])
    olderDaily?.resume()
    // A dated-only backfill can finish without touching production.
    await Promise.race([oldRequestInFlight.promise, older])
    pages.routes[ER_API_URL] = erApiTextFor(NEXT_DATE)
    pages.routes[FRANKFURTER_URL] = FRANKFURTER_TEXT
    newer.resume()
    let daily
    try {
      daily = await newer.outcome
      if (daily.result?.status === 'published') {
        const acknowledged = await readManifest()
        assert.equal(acknowledged.latestDate, NEXT_DATE)
        assert.ok(acknowledged.availableDates.includes(NEXT_DATE))
      }
    } finally {
      deliverOldRequest.resolve()
      await older
    }

    // A writer can decline the overlap, but its retry must publish once it clears.
    if (daily.error) daily = await publishOnce(pages, { now })
    assert.equal(daily.result?.status, 'published', daily.error?.stack)
    const finalManifest = await readManifest()
    assert.equal(finalManifest.latestDate, NEXT_DATE, `an in-flight ${olderWriter} rolled back a readable production day`)
    assert.ok(finalManifest.availableDates.includes(NEXT_DATE))
  })
}

test('classifyMissingHistoryDates separates carried-forward 28/30 gaps from new gaps', async () => {
  const build = await import('../worker/src/fx-publish/build.mjs')
  const makeWindow = (anchor, omitted) => {
    const out = []
    for (let i = 29; i >= 0; i -= 1) {
      const date = build.dateDaysBeforeUTC(anchor, i)
      if (!omitted.has(date)) out.push({ date, rates: { eur: 1, usd: 1.1 } })
    }
    return out
  }

  // Carried-forward 28/30 (2026-11-21 and 2026-12-03 absent before latestCarriedDate 2026-12-17)
  const carried = makeWindow('2026-12-18', new Set(['2026-11-21', '2026-12-03']))
  const carriedPrior = carried.filter((s) => s.date < '2026-12-18').map((s) => s.date)
  assert.deepEqual(
    build.classifyMissingHistoryDates({
      historyStartDate: '2026-11-19',
      publicationDate: '2026-12-18',
      historySnapshots: carried,
      carriedDates: carriedPrior
    }),
    {
      missingDates: ['2026-11-21', '2026-12-03'],
      newMissingDates: [],
      carriedMissingDates: ['2026-11-21', '2026-12-03'],
      latestCarriedDate: '2026-12-17'
    }
  )

  // Newly-opened gap (yesterday 2026-12-17 skipped, latestCarriedDate 2026-12-16)
  const skipped = makeWindow('2026-12-18', new Set(['2026-12-03', '2026-12-17']))
  const skippedPrior = skipped.filter((s) => s.date <= '2026-12-16').map((s) => s.date)
  assert.deepEqual(
    build.classifyMissingHistoryDates({
      historyStartDate: '2026-11-19',
      publicationDate: '2026-12-18',
      historySnapshots: skipped,
      carriedDates: skippedPrior
    }),
    {
      missingDates: ['2026-12-03', '2026-12-17'],
      newMissingDates: ['2026-12-17'],
      carriedMissingDates: ['2026-12-03'],
      latestCarriedDate: '2026-12-16'
    }
  )

  // Previously carried date dropped mid-window
  const droppedPrior = [...carriedPrior, '2026-12-03']
  assert.deepEqual(
    build.classifyMissingHistoryDates({
      historyStartDate: '2026-11-19',
      publicationDate: '2026-12-18',
      historySnapshots: carried,
      carriedDates: droppedPrior
    }).newMissingDates,
    ['2026-12-03']
  )

  // Empty cold-start archive treats all missing dates as new
  assert.deepEqual(
    build.classifyMissingHistoryDates({
      historyStartDate: '2026-11-19',
      publicationDate: '2026-12-18',
      historySnapshots: carried,
      carriedDates: []
    }).newMissingDates,
    ['2026-11-21', '2026-12-03']
  )
})

test('newly-opened gap in runDailyPublish still captures history_window_shorter_than_30_days', async () => {
  const build = await import('../worker/src/fx-publish/build.mjs')
  const pages = newWorld()
  const NEXT_DATE = '2026-11-12'
  // Publish 2026-11-12 directly on top of 2026-11-10 archive (skipping 2026-11-11).
  // 2026-10-13 rolled out of the 2026-10-14..2026-11-12 window, so 2026-11-11 is the sole new gap (29/30).
  const nextErApi = JSON.parse(ER_API_TEXT)
  nextErApi.time_last_update_unix += 86400
  nextErApi.time_last_update_utc = 'Thu, 12 Nov 2026 00:02:31 +0000'
  pages.routes[ER_API_URL] = JSON.stringify(nextErApi)
  const { result, error, allCaptures } = await publishOnce(pages, { now: new Date(`${NEXT_DATE}T01:00:00.000Z`) })
  assert.equal(error, undefined, error?.stack)
  assert.equal(result.status, 'published')
  const historyIssues = allCaptures.filter((issue) => issue.signal === 'history_window_shorter_than_30_days')
  assert.equal(historyIssues.length, 1)
  assert.deepEqual(historyIssues[0].context.new_missing_dates, ['2026-11-11'])
  assert.deepEqual(historyIssues[0].context.carried_missing_dates, [])
  assert.equal(historyIssues[0].context.available_history_days, 29)
  assert.equal(build.HISTORY_DAYS, 30)
})

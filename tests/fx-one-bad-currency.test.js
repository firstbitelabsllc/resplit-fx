// One bad minor currency must not stop the other rates, and no wrong
// or unmarked stale rate may be published. Replays whole days through the real
// compact publisher into an in-memory store, then reads them back through the
// gateway. No live network or store.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const FIXTURES = path.join(__dirname, 'fixtures', 'fx-publish')
const { ER_API_URL, FRANKFURTER_URL, PROTECTED_CORE_CURRENCIES, REFUSE_TOLERANCE, normalizeRates } = require('../scripts/lib/sources')
const ER_API = JSON.parse(fs.readFileSync(path.join(FIXTURES, 'er-api-2026-11-11.json'), 'utf8'))

// The published 2026-12-02 value and the bad value upstream sent from 2026-12-03.
const TRUSTED = 28.9555
const BAD = 2
const LAST_GOOD_DATE = '2026-12-02'
const NORMAL = { ...ER_API.rates, ZWG: TRUSTED, ZWL: TRUSTED }
const CODE_COUNT = Object.keys(NORMAL).length

function frankfurterV2Rows(date, ratesObj) {
  return JSON.stringify(
    Object.entries(ratesObj)
      .filter(([code]) => code.toUpperCase() !== 'EUR')
      .map(([code, rate]) => ({
        date,
        base: 'EUR',
        quote: code.toUpperCase(),
        rate,
      }))
  )
}

async function modules() {
  const [store, compact, contract, diagnostics] = await Promise.all([
    import('../worker/src/fx-store.mjs'),
    import('../worker/src/fx-publish/compact-publish.mjs'),
    import('../worker/src/fx-contract.mjs'),
    import('../worker/src/fx-diagnostics.mjs')
  ])
  return { ...store, ...compact, ...contract, ...diagnostics }
}

/** A store that already serves three normal days ending 2026-12-02. */
async function newWorld() {
  const { createMemoryR2Bucket, createR2ArchiveStore, runCompactDailyPublish } = await modules()
  const store = createR2ArchiveStore(createMemoryR2Bucket())
  const world = {
    store,
    async publish(date, { rates = {}, omit = [], secondary = null, reader = store } = {}) {
      const upstream = Object.fromEntries(Object.entries({ ...NORMAL, ...rates }).filter(([code]) => !omit.includes(code)))
      const captures = []
      const routes = {
        [FRANKFURTER_URL]: frankfurterV2Rows(date, upstream)
      }
      if (secondary) {
        // Private er-api transition cross-check fixture: core rates plus any explicit overrides.
        const secRates = Object.fromEntries(
          Object.entries(NORMAL).filter(([code]) => PROTECTED_CORE_CURRENCIES.has(code.toLowerCase()))
        )
        routes[ER_API_URL] = JSON.stringify({
          ...ER_API,
          time_last_update_utc: new Date(`${date}T00:02:32Z`).toUTCString(),
          rates: { ...secRates, ...secondary }
        })
      }
      let result = null
      let error = null
      try {
        result = await runCompactDailyPublish({
          now: new Date(`${date}T01:00:00Z`),
          fetchImpl: async (url) => Object.hasOwn(routes, String(url))
            ? new Response(routes[String(url)], { status: 200 })
            : new Response('unavailable', { status: 503 }),
          store: reader,
          enablePrivateErApiCheck: Boolean(secondary),
          requireFullArchiveSpan: false,
          capture: async (issue) => { captures.push(issue) }
        })
      } catch (caught) {
        error = caught
      }
      return { result, error, captures }
    },
    async publishOk(date, options) {
      const run = await world.publish(date, options)
      assert.equal(run.error, null, `${date}: ${run.error?.stack}`)
      assert.equal(run.result.status, 'published', date)
      return { ...run, snapshot: await store.readSnapshot(date), manifest: (await store.readManifest()).manifest }
    },
    latestDate: async () => (await store.readManifest()).manifest.latestDate
  }
  for (const date of ['2026-11-30', '2026-12-01', LAST_GOOD_DATE]) await world.publishOk(date)
  return world
}

const errorAlerts = (run) => run.captures.filter((issue) => issue.level === 'error')

function assertWithheld(run, codes) {
  for (const code of codes) assert.equal(Object.hasOwn(run.snapshot.rates, code), false, `${code} must be absent`)
  assert.equal(Object.keys(run.snapshot.rates).length, CODE_COUNT - codes.length)
  assert.equal(run.manifest.supportedCurrencies.length, CODE_COUNT, 'a withheld code stays a known currency')
  const alerts = errorAlerts(run)
  assert.equal(alerts.length, 1, 'one error alert a day')
  assert.equal(alerts[0].signal, 'fx_rate_quarantine_escalated')
  for (const code of codes) assert.match(alerts[0].error.message, new RegExp(`\\b${code}\\b`))
}

test('(a) Dec 3 replay: ZWG and ZWL at 2 for days stay out, everything else publishes, then both return', async () => {
  const world = await newWorld()
  const bad = { ZWG: BAD, ZWL: BAD }

  // Day 1 is unchanged: carried forward, recorded and warned.
  const day1 = await world.publishOk('2026-12-03', { rates: bad })
  assert.equal(day1.snapshot.rates.zwg, TRUSTED)
  assert.deepEqual(day1.snapshot.quarantinedStreaks, { zwg: 1, zwl: 1 })
  assert.deepEqual(errorAlerts(day1), [])

  // Days 2 to 5: the bad pair is absent and every other currency is that day's.
  for (const [index, date] of ['2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07'].entries()) {
    const usd = NORMAL.USD * (1 + (index + 1) / 1000)
    const run = await world.publishOk(date, { rates: { ...bad, USD: usd } })
    assertWithheld(run, ['zwg', 'zwl'])
    assert.equal(run.snapshot.rates.usd, usd)
    assert.deepEqual(run.snapshot.quarantinedStreaks, { zwg: index + 2, zwl: index + 2 })
    assert.deepEqual(run.manifest.incompleteDates.at(-1), { date, absentCodes: ['zwg', 'zwl'], partialRecovery: false })
  }

  const recovered = await world.publishOk('2026-12-08')
  assert.equal(recovered.snapshot.rates.zwg, TRUSTED)
  assert.equal(recovered.snapshot.rates.zwl, TRUSTED)
  assert.equal(recovered.snapshot.quarantinedStreaks, undefined)
  assert.deepEqual(errorAlerts(recovered), [])
})

test('(a) clients see an earlier dated rate marked as a fallback, never a zero, an error or an unmarked stale rate', async (t) => {
  const world = await newWorld()
  for (const date of ['2026-12-03', '2026-12-04', '2026-12-05']) {
    await world.publishOk(date, { rates: { ZWG: BAD, ZWL: BAD } })
  }
  const { buildFxQuoteResponse, buildFxHistoryResponse, buildFxCoverageReport } = await modules()
  const { store } = world

  // As a past date (archive path) and as today (latest.json path).
  for (const now of ['2026-12-20T12:00:00Z', '2026-12-05T12:00:00Z']) {
    t.mock.timers.enable({ apis: ['Date'], now: new Date(now) })
    for (const [from, to] of [['ZWG', 'USD'], ['USD', 'ZWG']]) {
      const quote = await buildFxQuoteResponse({ from, to, date: '2026-12-05', store })
      assert.equal(quote.resolutionKind, 'prior_day_fallback')
      assert.equal(quote.resolvedDate, '2026-12-03')
      assert.match(quote.warning, /2026-12-03/)
      assert.ok(quote.rate > 0)
    }
    const other = await buildFxQuoteResponse({ from: 'USD', to: 'AED', date: '2026-12-05', store })
    assert.equal(other.resolutionKind, 'exact')
    t.mock.timers.reset()
  }
  assert.equal((await buildFxQuoteResponse({ from: 'ZWG', to: 'EUR', date: LAST_GOOD_DATE, store })).resolutionKind, 'exact')

  const history = await buildFxHistoryResponse({ from: 'USD', to: 'ZWG', start: '2026-12-01', end: '2026-12-05', store })
  assert.deepEqual(history.points.map((point) => point.date), ['2026-12-01', '2026-12-02', '2026-12-03'])
  assert.ok(history.points.every((point) => point.rate > 0))
  assert.deepEqual(history.coverage.absentDates, [
    { date: '2026-12-04', currencies: ['ZWG'] },
    { date: '2026-12-05', currencies: ['ZWG'] }
  ])
  const coverage = await buildFxCoverageReport({ from: 'ZWG', to: 'USD', anchorDate: '2026-12-05', days: 5, store })
  assert.ok(coverage.signals.includes('prior_day_fallback_used'))
})

test('(b) a lasting revaluation of a minor stays out and alerts every day while the second source does not list it', async () => {
  const world = await newWorld()
  await world.publishOk('2026-12-03', { rates: { ZWG: 90 } })
  for (const [index, date] of ['2026-12-04', '2026-12-05', '2026-12-06', '2026-12-07'].entries()) {
    const run = await world.publishOk(date, { rates: { ZWG: 90 } })
    assertWithheld(run, ['zwg'])
    // Always judged against the last trusted rate; the count keeps moving.
    assert.equal(run.snapshot.quarantinedAnomalies[0].priorRate, TRUSTED)
    assert.equal(run.snapshot.quarantinedStreaks.zwg, index + 2)
  }
})

test('(b) a revaluation returns once the second source agrees within the refuse tolerance', async () => {
  const world = await newWorld()
  await world.publishOk('2026-12-03', { rates: { ZWG: 90 } })
  const withheld = await world.publishOk('2026-12-04', { rates: { ZWG: 90 }, secondary: { ZWG: 90 } })
  assertWithheld(withheld, ['zwg'])
  const back = await world.publishOk('2026-12-05', { rates: { ZWG: 90 }, secondary: { ZWG: 90 * (1 + REFUSE_TOLERANCE / 2) } })
  assert.equal(back.snapshot.rates.zwg, 90)
  assert.equal(back.snapshot.quarantinedStreaks, undefined)
  assert.deepEqual(errorAlerts(back), [])
  // The confirmed level is the new trusted rate.
  assert.equal((await world.publishOk('2026-12-06', { rates: { ZWG: 91 } })).snapshot.rates.zwg, 91)
})

test('(b) a second source that already shows the revaluation on day 1 stops the carry-forward', async () => {
  const world = await newWorld()
  const day1 = await world.publishOk('2026-12-03', { rates: { ZWG: 90 }, secondary: { ZWG: 90 } })
  assertWithheld(day1, ['zwg'])
  assert.equal((await world.publishOk('2026-12-04', { rates: { ZWG: 90 }, secondary: { ZWG: 90 } })).snapshot.rates.zwg, 90)
})

test('(c) a bad major currency refuses the whole table, alone or beside a withheld minor', async () => {
  const world = await newWorld()
  assert.ok((await world.publish('2026-12-03', { rates: { JPY: NORMAL.JPY * 3 }, secondary: null })).error)
  assert.equal(await world.latestDate(), LAST_GOOD_DATE)

  await world.publishOk('2026-12-03', { rates: { ZWG: BAD } })
  await world.publishOk('2026-12-04', { rates: { ZWG: BAD } })
  const beside = await world.publish('2026-12-05', { rates: { ZWG: BAD, JPY: NORMAL.JPY * 3 }, secondary: null })
  assert.match(beside.error?.message, /jpy/)
  const missing = await world.publish('2026-12-05', { rates: { ZWG: BAD }, omit: ['JPY'] })
  assert.match(missing.error?.message, /missing required picker currency.*jpy|missing 1 trusted currency.*jpy/i)
  assert.equal(await world.latestDate(), '2026-12-04')
})

test('(d) more bad currencies than the limit refuse the whole table, counting those already withheld', async () => {
  const world = await newWorld()
  const triple = (codes) => Object.fromEntries(codes.map((code) => [code, NORMAL[code] * 3]))
  assert.ok((await world.publish('2026-12-03', { rates: triple(['AFN', 'ALL', 'AMD', 'AOA']) })).error)
  assert.equal(await world.latestDate(), LAST_GOOD_DATE)

  await world.publishOk('2026-12-03', { rates: triple(['AFN', 'ALL']) })
  await world.publishOk('2026-12-04', { rates: triple(['AFN', 'ALL']) })
  const over = await world.publish('2026-12-05', { rates: triple(['AFN', 'ALL', 'AMD', 'AOA']) })
  assert.ok(over.error)
  assert.equal(errorAlerts(over).length, 1)
  // Leaving a withheld code out of the upstream table does not free a slot.
  const omitted = await world.publish('2026-12-05', { rates: triple(['ALL', 'AMD', 'AOA']), omit: ['AFN'] })
  assert.equal(omitted.error?.code, 'FX_QUARANTINE_REFUSED')
  assert.equal(await world.latestDate(), '2026-12-04')

  const three = await world.publishOk('2026-12-05', { rates: triple(['AFN', 'ALL', 'AMD']) })
  assertWithheld(three, ['afn', 'all'])
  assert.equal(three.snapshot.rates.amd, normalizeRates(NORMAL).amd)
})

test('(e) a missing, disagreeing or silent second source never lets the currency back in', async () => {
  const world = await newWorld()
  await world.publishOk('2026-12-03', { rates: { ZWG: 90 } })
  const cases = [
    ['2026-12-04', null],
    ['2026-12-05', { ZWG: TRUSTED }],
    ['2026-12-06', { ZWG: 90 * (1 + REFUSE_TOLERANCE * 1.5) }],
    ['2026-12-07', {}]
  ]
  for (const [date, secondary] of cases) {
    const run = await world.publishOk(date, { rates: { ZWG: 90 }, secondary })
    assert.equal(Object.hasOwn(run.snapshot.rates, 'zwg'), false, date)
    assert.ok(errorAlerts(run).some((issue) => /\bzwg\b/.test(issue.error.message)), date)
  }
})

test('a withheld currency the upstream then drops stays withheld and known, and returns against its last trusted rate', async () => {
  const world = await newWorld()
  await world.publishOk('2026-12-03', { rates: { ZWG: BAD } })
  assertWithheld(await world.publishOk('2026-12-04', { omit: ['ZWG'] }), ['zwg'])
  assertWithheld(await world.publishOk('2026-12-05', { omit: ['ZWG'] }), ['zwg'])
  assertWithheld(await world.publishOk('2026-12-06', { rates: { ZWG: BAD } }), ['zwg'])
  assert.equal((await world.publishOk('2026-12-07')).snapshot.rates.zwg, TRUSTED)
  // A currency that is not under quarantine still may not disappear.
  const dropped = await world.publish('2026-12-08', { omit: ['ZWL'] })
  assert.match(dropped.error?.message, /missing 1 trusted currency.*zwl/)
})

test('an unreadable day count withholds instead of restarting the carry-forward', async () => {
  const world = await newWorld()
  await world.publishOk('2026-12-03', { rates: { ZWG: BAD } })
  const reader = { ...world.store, readSnapshot: async (date, options) => {
    if (date === '2026-12-03') throw new Error('injected read failure')
    return world.store.readSnapshot(date, options)
  } }
  assertWithheld(await world.publishOk('2026-12-04', { rates: { ZWG: BAD }, reader }), ['zwg'])
})

test('an unreadable day count keeps a withheld currency the upstream dropped: alerted, known and quotable', async () => {
  const world = await newWorld()
  const { buildFxQuoteResponse } = await modules()
  await world.publishOk('2026-12-03', { rates: { ZWG: BAD } })
  await world.publishOk('2026-12-04', { rates: { ZWG: BAD } })
  for (const [date, unreadable] of [['2026-12-05', '2026-12-04'], ['2026-12-06', '2026-12-05']]) {
    const reader = { ...world.store, readSnapshot: async (day, options) => {
      if (day === unreadable) throw new Error('injected read failure')
      return world.store.readSnapshot(day, options)
    } }
    const run = await world.publishOk(date, { omit: ['ZWG'], reader })
    assertWithheld(run, ['zwg'])
    assert.equal(run.snapshot.quarantinedAnomalies[0].priorRate, TRUSTED)
  }
  // A readable count carries on from there, and the archived days still answer.
  assert.equal((await world.publishOk('2026-12-07', { omit: ['ZWG'] })).snapshot.quarantinedStreaks.zwg, 3)
  const quote = await buildFxQuoteResponse({ from: 'ZWG', to: 'USD', date: '2026-12-01', store: world.store })
  assert.equal(quote.resolutionKind, 'exact')
  assert.equal((await world.publishOk('2026-12-08')).snapshot.rates.zwg, TRUSTED)
})

test('range backfill counts quarantine days across its own days and keeps withheld codes known', async () => {
  const world = await newWorld()
  const { runCompactRangeBackfill } = await modules()
  const saved = (date, rates) => ({
    date,
    generatedAt: new Date(`${date}T01:00:00Z`),
    frankfurterText: frankfurterV2Rows(date, { ...NORMAL, ...rates })
  })
  await runCompactRangeBackfill({
    days: ['2026-12-03', '2026-12-04', '2026-12-06'].map((date) => saved(date, { ZWG: BAD })),
    store: world.store,
    today: '2026-12-08'
  })
  assert.equal((await world.store.readSnapshot('2026-12-03')).rates.zwg, TRUSTED)
  assert.equal(Object.hasOwn((await world.store.readSnapshot('2026-12-04')).rates, 'zwg'), false)
  // Filling an older gap leaves latest alone and must not forget the withheld code.
  await runCompactRangeBackfill({ days: [saved('2026-12-05', { ZWG: BAD })], store: world.store, today: '2026-12-08' })
  assert.equal(Object.hasOwn((await world.store.readSnapshot('2026-12-05')).rates, 'zwg'), false)
  const { manifest } = await world.store.readManifest()
  assert.equal(manifest.latestDate, '2026-12-06')
  assert.ok(manifest.supportedCurrencies.includes('zwg'))
})

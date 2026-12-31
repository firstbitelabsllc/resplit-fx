// Tests for switching Resplit's daily FX publisher from open.er-api.com to
// Frankfurter v2 blended rates. Every requirement has a targeted guard test
// using made-up fixtures and zero live network calls.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const {
  APP_PICKER_CURRENCIES,
  ER_API_URL,
  FRANKFURTER_SOURCE_ID,
  FRANKFURTER_URL,
  assertFrankfurterBlendedUrl,
  fetchFrankfurterSnapshot,
  normalizeRates,
  parseFrankfurterSnapshot,
} = require('../scripts/lib/sources')
const { computeExactCrossRate } = require('../scripts/lib/cross-rate')

const ROOT = path.join(__dirname, '..')
const EXPECTED_PICKER_47 = [
  'AED', 'ARS', 'AUD', 'BDT', 'BHD', 'BRL', 'CAD', 'CHF', 'CLP', 'CNY',
  'COP', 'CZK', 'DKK', 'EGP', 'EUR', 'GBP', 'HKD', 'HUF', 'IDR', 'ILS',
  'INR', 'ISK', 'JPY', 'KRW', 'KWD', 'LKR', 'MAD', 'MXN', 'MYR', 'NOK',
  'NZD', 'OMR', 'PEN', 'PHP', 'PKR', 'PLN', 'QAR', 'RON', 'SAR', 'SEK',
  'SGD', 'THB', 'TRY', 'TWD', 'USD', 'VND', 'ZAR',
]

// Made-up synthetic EUR-base rates for all 47 picker currencies plus two
// legacy-only currencies (FJD, BGN) representing pre-switch archive history.
const SYNTHETIC_PICKER_RATES = {
  aed: 4.01, ars: 1650.0, aud: 1.64, bdt: 135.0, bhd: 0.41, brl: 6.1,
  cad: 1.54, chf: 0.93, clp: 1090.0, cny: 7.35, cop: 3700.0, czk: 24.5,
  dkk: 7.46, egp: 58.2, eur: 1, gbp: 0.84, hkd: 8.5, huf: 368.0,
  idr: 19800.0, ils: 3.55, inr: 101.0, isk: 136.0, jpy: 174.0, krw: 1450.0,
  kwd: 0.335, lkr: 360.0, mad: 10.9, mxn: 21.0, myr: 4.48, nok: 10.65,
  nzd: 1.98, omr: 0.42, pen: 3.76, php: 69.5, pkr: 300.0, pln: 4.42,
  qar: 3.98, ron: 5.34, sar: 4.09, sek: 11.15, sgd: 1.4, thb: 36.8,
  try: 55.2, twd: 35.8, usd: 1.09, vnd: 28000.0, zar: 18.8,
}

function makeFrankfurterV2Rows(date, { overrides = {}, dateOverrides = {}, omit = [], extraRows = [] } = {}) {
  const omitSet = new Set(omit.map((c) => c.toUpperCase()))
  const rows = []
  for (const code of EXPECTED_PICKER_47) {
    if (code === 'EUR' || omitSet.has(code)) continue
    const lower = code.toLowerCase()
    rows.push({
      date: dateOverrides[code] ?? date,
      base: 'EUR',
      quote: code,
      rate: Object.hasOwn(overrides, code) ? overrides[code] : SYNTHETIC_PICKER_RATES[lower],
    })
  }
  return [...rows, ...extraRows]
}

function makeErApiPayload(date, { overrides = {} } = {}) {
  const rates = {
    ...Object.fromEntries(Object.entries(SYNTHETIC_PICKER_RATES).map(([k, v]) => [k.toUpperCase(), v * 1.002])),
    EUR: 1,
    FJD: 2.51,
    BGN: 1.95583,
    ...overrides,
  }
  return {
    result: 'success',
    base_code: 'EUR',
    time_last_update_utc: new Date(`${date}T00:02:00Z`).toUTCString().replace('GMT', '+0000'),
    rates,
  }
}

function makeFakeSentry() {
  const captures = []
  const checkIns = []
  let seq = 0
  return {
    captures,
    checkIns,
    withScope(fn) {
      const state = { level: 'error', tags: {}, contexts: {} }
      this._pending = state
      fn({
        setLevel(v) { state.level = v },
        setTag(k, v) { state.tags[k] = v },
        setContext(k, v) { state.contexts[k] = v },
      })
    },
    captureException(err) { captures.push({ ...this._pending, error: err }) },
    captureMessage(msg) { captures.push({ ...this._pending, message: msg }) },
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
    async flush() { return true },
  }
}

async function seedLegacyErApiArchive(daysWithRates) {
  const { createMemoryR2Bucket, createR2ArchiveStore } = await import('../worker/src/fx-store.mjs')
  const { buildCompactPackage } = await import('../worker/src/fx-publish/compact-publish.mjs')

  const ordered = [...daysWithRates].sort((a, b) => a.date.localeCompare(b.date))
  const latest = ordered[ordered.length - 1]
  const pkg = await buildCompactPackage({
    dateToday: latest.date,
    latestRates: latest.rates,
    archiveSnapshots: ordered,
    reconciliation: {
      publishedSource: 'er-api',
      publishedDate: latest.date,
      upstreamDate: latest.date,
      stale: false,
      sources: [{ source: 'er-api', date: latest.date, currencyCount: Object.keys(latest.rates).length, fresh: true, ageHours: 0 }],
      agreement: null,
    },
    generatedAt: `${latest.date}T01:00:00.000Z`,
  })

  const bucket = createMemoryR2Bucket()
  const store = createR2ArchiveStore(bucket)
  for (const snap of ordered) {
    const sha = pkg.snapshotDigests[snap.date]
    const body = snap.date === latest.date
      ? pkg.snapshotText
      : JSON.stringify({
        schemaVersion: 2,
        date: snap.date,
        base: 'eur',
        rates: normalizeRates(snap.rates),
        publishedSource: 'er-api',
        upstreamDate: snap.date,
        sha256: sha,
      })
    await store.putSnapshotImmutable(snap.date, body, sha)
  }
  for (const [year, text] of pkg.yearTexts.entries()) {
    await store.putYearImmutable(year, text, pkg.yearDigests[year])
  }
  await store.commitManifest(pkg.manifestText, { expectedEtag: null, sha256: pkg.manifestSha256 })
  for (const [year, text] of pkg.yearTexts.entries()) {
    await store.putYear(year, text, pkg.yearDigests[year])
  }
  await store.putMeta(pkg.metaText, pkg.metaSha256)
  await store.putLatest(pkg.latestText, pkg.latestSha256)
  bucket.putLog.length = 0
  return { bucket, store }
}

// --- Rule 1: Blended rates only; never expand=providers or per-bank figures ---

test('Rule 1: canonical Frankfurter v2 URL is blended-only and guards reject expand=providers in URL or payload', async () => {
  const parsed = new URL(FRANKFURTER_URL)
  assert.equal(parsed.origin, 'https://api.frankfurter.dev')
  assert.equal(parsed.pathname, '/v2/rates')
  assert.equal(parsed.searchParams.get('base'), 'EUR')
  assert.equal(parsed.searchParams.has('expand'), false)

  assert.throws(
    () => assertFrankfurterBlendedUrl('https://api.frankfurter.dev/v2/rates?base=EUR&expand=providers'),
    /expand parameter is forbidden/
  )
  assert.throws(
    () => assertFrankfurterBlendedUrl('https://api.frankfurter.dev/v2/providers'),
    /provider endpoint is forbidden/
  )

  let calledNetwork = false
  await assert.rejects(
    () => fetchFrankfurterSnapshot({
      url: 'https://api.frankfurter.dev/v2/rates?base=EUR&expand=providers',
      fetchJson: async () => { calledNetwork = true; return [] },
    }),
    /expand parameter is forbidden/
  )
  assert.equal(calledNetwork, false, 'forbidden expand=providers URL must fail before hitting network')

  const expandedRows = makeFrankfurterV2Rows('2026-12-31')
  expandedRows[0] = { ...expandedRows[0], providers: [{ provider: 'ECB', rate: 4.01 }] }
  assert.throws(
    () => parseFrankfurterSnapshot(expandedRows),
    /per-provider rate data is forbidden/
  )

  const singleProviderRows = makeFrankfurterV2Rows('2026-12-31')
  singleProviderRows[0] = { ...singleProviderRows[0], provider: 'TCMB' }
  assert.throws(
    () => parseFrankfurterSnapshot(singleProviderRows),
    /per-provider rate data is forbidden/
  )
})

// --- Rule 2: All 47 picker currencies covered, EUR = 1.0, missing/zero/negative/absurd jump stops publishing and raises alarm ---

test('Rule 2: APP_PICKER_CURRENCIES matches all 47 picker codes and EUR is exact 1.0', () => {
  assert.equal(APP_PICKER_CURRENCIES.length, 47)
  assert.deepEqual(
    APP_PICKER_CURRENCIES.map((c) => c.toUpperCase()),
    EXPECTED_PICKER_47
  )
  const parsed = parseFrankfurterSnapshot(makeFrankfurterV2Rows('2026-12-31'))
  assert.equal(parsed.source, FRANKFURTER_SOURCE_ID)
  assert.equal(parsed.rates.eur, 1)
  assert.equal(Object.keys(parsed.rates).length, 47)
})

test('Rule 2: missing picker currency, zero, negative, bad EUR, or >2x jump stops publishing (0 writes) and raises alarm', async () => {
  const { createHandler } = await import('../worker/src/fx-publish/handler.mjs')
  const priorDate = '2026-12-30'
  const publishDate = '2026-12-31'

  const faultCases = [
    {
      name: 'missing picker currency (OMR)',
      rows: makeFrankfurterV2Rows(publishDate, { omit: ['OMR'] }),
      expectedPattern: /missing required picker|OMR|omr|expected at least 47/i,
    },
    {
      name: 'zero rate (VND = 0)',
      rows: makeFrankfurterV2Rows(publishDate, { overrides: { VND: 0 } }),
      expectedPattern: /non-positive rate for VND/i,
    },
    {
      name: 'negative rate (TRY = -55)',
      rows: makeFrankfurterV2Rows(publishDate, { overrides: { TRY: -55 } }),
      expectedPattern: /non-positive rate for TRY/i,
    },
    {
      name: 'bad EUR self-rate (EUR = 1.05)',
      rows: makeFrankfurterV2Rows(publishDate, {
        extraRows: [{ date: publishDate, base: 'EUR', quote: 'EUR', rate: 1.05 }],
      }),
      expectedPattern: /EUR self-rate must equal 1/i,
    },
    {
      name: 'absurd >2x jump on picker currency (BDT 3x)',
      rows: makeFrankfurterV2Rows(publishDate, { overrides: { BDT: SYNTHETIC_PICKER_RATES.bdt * 3 } }),
      expectedPattern: /rate-sanity|bdt/i,
    },
    {
      name: 'absurd <0.5x drop on picker currency (USD 0.4x)',
      rows: makeFrankfurterV2Rows(publishDate, { overrides: { USD: SYNTHETIC_PICKER_RATES.usd * 0.4 } }),
      expectedPattern: /rate-sanity|usd/i,
    },
  ]

  for (const tc of faultCases) {
    const { bucket, store } = await seedLegacyErApiArchive([
      { date: priorDate, rates: { ...SYNTHETIC_PICKER_RATES, fjd: 2.5, bgn: 1.95583 } },
    ])
    const sentry = makeFakeSentry()
    const handler = createHandler({
      fetchImpl: async () => Response.json(tc.rows),
      sentrySdk: sentry,
      writeLine: () => {},
    })

    await assert.rejects(
      () => handler.scheduled(
        { cron: '0 1-23 * * *', scheduledTime: Date.parse(`${publishDate}T02:00:00Z`) },
        { FX_ARCHIVE: bucket, SENTRY_DSN: 'https://key@sentry.invalid/1' }
      ),
      tc.expectedPattern,
      `${tc.name} must refuse publish`
    )
    assert.equal(bucket.putLog.length, 0, `${tc.name} must write 0 R2 objects`)
    assert.equal((await store.readManifest()).manifest.latestDate, priorDate, `${tc.name} must keep prior manifest`)
    assert.ok(sentry.captures.length >= 1, `${tc.name} must raise Sentry alarm`)
    assert.equal(sentry.checkIns.at(-1).status, 'error', `${tc.name} must check in error`)
  }
})

// --- Rule 3: Old days immutable, day file carries source + upstreamDate, no date relabelling (weekend/holiday) ---

test('Rule 3: day snapshot carries source and upstreamDate; weekend mixed-date (PEN lagged) never relabels rates', async () => {
  const { createHandler } = await import('../worker/src/fx-publish/handler.mjs')
  const { buildFxQuoteResponse } = await import('../worker/src/fx-contract.mjs')

  const friday = '2026-12-18'
  const saturday = '2026-12-19'
  const sunday = '2026-12-20'

  const { bucket, store } = await seedLegacyErApiArchive([
    { date: friday, rates: { ...SYNTHETIC_PICKER_RATES, fjd: 2.5, bgn: 1.95583 } },
  ])
  const fridayBeforeRaw = bucket.objects.get(`snapshots/${friday}.json`).text
  const sentry = makeFakeSentry()

  // Saturday: 45 picker currencies have 2026-12-19, PEN still has 2026-12-18 (exact live weekend behavior).
  const saturdayMixedRows = makeFrankfurterV2Rows(saturday, { dateOverrides: { PEN: friday } })
  const handler = createHandler({
    fetchImpl: async () => Response.json(saturdayMixedRows),
    sentrySdk: sentry,
    writeLine: () => {},
  })

  await handler.scheduled(
    { cron: '0 1-23 * * *', scheduledTime: Date.parse(`${saturday}T02:00:00Z`) },
    { FX_ARCHIVE: bucket, SENTRY_DSN: 'https://key@sentry.invalid/1' }
  )
  assert.equal(bucket.putLog.length, 0, 'mixed-date Saturday must publish 0 objects and never relabel PEN to Saturday')
  assert.equal((await store.readManifest()).manifest.latestDate, friday)

  // Gateway serves Friday honestly as prior_day_fallback for a Saturday quote.
  const satQuote = await buildFxQuoteResponse({ from: 'USD', to: 'PEN', date: saturday, store })
  assert.equal(satQuote.resolutionKind, 'prior_day_fallback')
  assert.equal(satQuote.resolvedDate, friday)

  // Sunday: all 46 non-EUR picker currencies carry 2026-12-20 -> publishes cleanly with source + upstreamDate.
  const sundayRows = makeFrankfurterV2Rows(sunday, { overrides: { USD: 1.095 } })
  const sunHandler = createHandler({
    fetchImpl: async () => Response.json(sundayRows),
    sentrySdk: sentry,
    writeLine: () => {},
  })
  await sunHandler.scheduled(
    { cron: '0 1-23 * * *', scheduledTime: Date.parse(`${sunday}T02:00:00Z`) },
    { FX_ARCHIVE: bucket, SENTRY_DSN: 'https://key@sentry.invalid/1' }
  )

  const sunSnap = await store.readSnapshot(sunday)
  assert.equal(sunSnap.publishedSource, FRANKFURTER_SOURCE_ID)
  assert.equal(sunSnap.upstreamDate, sunday)
  assert.equal(sunSnap.date, sunday)
  assert.equal(sunSnap.rates.eur, 1)
  assert.equal(sunSnap.rates.usd, 1.095)
  assert.deepEqual(sunSnap.sources.map((s) => s.source), [FRANKFURTER_SOURCE_ID])
  // Friday's archived snapshot is completely untouched byte-for-byte.
  assert.equal(bucket.objects.get(`snapshots/${friday}.json`).text, fridayBeforeRaw)
})

// --- Rule 4: Source down or stale -> publish nothing, keep last good state, retry next run, NO er-api fallback ---

test('Rule 4: Frankfurter down or stale publishes nothing, never falls back to er-api, and succeeds on retry', async () => {
  const { createHandler } = await import('../worker/src/fx-publish/handler.mjs')
  const priorDate = '2026-12-30'
  const publishDate = '2026-12-31'

  const { bucket, store } = await seedLegacyErApiArchive([
    { date: priorDate, rates: { ...SYNTHETIC_PICKER_RATES, fjd: 2.5, bgn: 1.95583 } },
  ])
  const sentry = makeFakeSentry()
  const logs = []
  let ffMode = 'down'
  let erApiHitCount = 0

  const handler = createHandler({
    fetchImpl: async (url) => {
      const s = String(url)
      if (s === ER_API_URL) {
        erApiHitCount += 1
        return Response.json(makeErApiPayload(publishDate))
      }
      if (s === FRANKFURTER_URL) {
        if (ffMode === 'down') return new Response('upstream unavailable', { status: 503 })
        if (ffMode === 'stale_yesterday') return Response.json(makeFrankfurterV2Rows(priorDate))
        if (ffMode === 'stale_week') return Response.json(makeFrankfurterV2Rows('2026-12-20'))
        return Response.json(makeFrankfurterV2Rows(publishDate, { overrides: { USD: 1.091 } }))
      }
      return new Response('not found', { status: 404 })
    },
    sentrySdk: sentry,
    writeLine: (level, line) => logs.push({ level, line }),
  })
  const env = {
    FX_ARCHIVE: bucket,
    SENTRY_DSN: 'https://key@sentry.invalid/1',
    FX_ENABLE_ER_API_CROSS_CHECK: '1',
  }

  // 1. Frankfurter 503 -> must fail closed even though er-api has HTTP 200 for today.
  await assert.rejects(
    () => handler.scheduled({ cron: '0 1-23 * * *', scheduledTime: Date.parse(`${publishDate}T01:00:00Z`) }, env),
    /Frankfurter v2 unavailable|503/
  )
  assert.equal(bucket.putLog.length, 0)
  assert.equal((await store.readManifest()).manifest.latestDate, priorDate)
  assert.equal(erApiHitCount, 0, 'er-api must not even be fetched as fallback when Frankfurter fails')

  // 2. Frankfurter stale by 1 day -> waits, 0 writes, keeps priorDate.
  ffMode = 'stale_yesterday'
  await handler.scheduled({ cron: '0 1-23 * * *', scheduledTime: Date.parse(`${publishDate}T02:00:00Z`) }, env)
  assert.equal(bucket.putLog.length, 0)
  assert.equal((await store.readManifest()).manifest.latestDate, priorDate)

  // 3. Frankfurter stale >96h (11 days old) -> fails hard immediately, 0 writes, raises alarm.
  ffMode = 'stale_week'
  await assert.rejects(
    () => handler.scheduled({ cron: '0 1-23 * * *', scheduledTime: Date.parse(`${publishDate}T03:00:00Z`) }, env),
    /stale/i
  )
  assert.equal(bucket.putLog.length, 0)
  assert.equal((await store.readManifest()).manifest.latestDate, priorDate)

  // 4. Next run: Frankfurter recovers -> publishes Frankfurter v2 rates; er-api compared privately only and NEVER published.
  ffMode = 'ok'
  await handler.scheduled({ cron: '0 1-23 * * *', scheduledTime: Date.parse(`${publishDate}T04:00:00Z`) }, env)
  assert.equal(bucket.putLog.length, 6)
  assert.ok(erApiHitCount >= 1, 'private er-api comparison ran when opt-in env flag was set')

  const snap = await store.readSnapshot(publishDate)
  const latest = await store.readLatest()
  const meta = await store.readMeta()
  assert.equal(snap.publishedSource, FRANKFURTER_SOURCE_ID)
  assert.equal(snap.rates.usd, 1.091, 'published rate must be Frankfurter value, not er-api')
  assert.equal(latest.rates.usd, 1.091)
  assert.deepEqual(meta.sources, [FRANKFURTER_SOURCE_ID])
  assert.equal(JSON.stringify(snap).includes('er-api'), false, 'published snapshot must never contain er-api')
  assert.equal(JSON.stringify(latest).includes('er-api'), false, 'published latest.json must never contain er-api')
  assert.equal(JSON.stringify(meta).includes('er-api'), false, 'published meta.json must never contain er-api')
})

// --- Addition (1): Old receipts show the exact same amounts to the cent before and after the switch ---

test('Addition 1: old receipts convert to the exact same cent before and after switching to Frankfurter v2', async () => {
  const { runCompactDailyPublish } = await import('../worker/src/fx-publish/compact-publish.mjs')
  const { buildFxQuoteResponse } = await import('../worker/src/fx-contract.mjs')

  const roundCents = (amount) => Math.round(amount * 100) / 100

  // Three made-up pre-switch archive days with distinct historical rates,
  // including legacy non-picker currencies (FJD, BGN).
  const oldDay1 = {
    date: '2026-08-14',
    rates: { ...SYNTHETIC_PICKER_RATES, usd: 1.0715, jpy: 168.42, kwd: 0.3291, cop: 3812.5, fjd: 2.48, bgn: 1.95583 },
  }
  const oldDay2 = {
    date: '2026-10-03',
    rates: { ...SYNTHETIC_PICKER_RATES, usd: 1.1042, jpy: 171.95, vnd: 27910.0, gbp: 0.8512, fjd: 2.52, bgn: 1.95583 },
  }
  const oldDay3 = {
    date: '2026-12-30',
    rates: { ...SYNTHETIC_PICKER_RATES, usd: 1.0885, jpy: 173.8, mxn: 21.15, fjd: 2.5, bgn: 1.95583 },
  }

  const { bucket, store } = await seedLegacyErApiArchive([oldDay1, oldDay2, oldDay3])

  // Made-up old receipts:
  // (a) receipts that query the archive for their receipt date (no local saved rate yet)
  // (b) receipts with a locally saved rate (FXKeptRates model: amount * savedRate)
  const archivedReceipts = [
    { name: 'Tokyo dinner', date: '2026-08-14', amount: 14850, from: 'JPY', to: 'USD' },
    { name: 'Bogota hotel', date: '2026-08-14', amount: 425000, from: 'COP', to: 'USD' },
    { name: 'Kuwait coffee', date: '2026-08-14', amount: 12.75, from: 'KWD', to: 'EUR' },
    { name: 'Fiji ferry (legacy non-picker)', date: '2026-08-14', amount: 89.5, from: 'FJD', to: 'USD' },
    { name: 'Sofia dinner (legacy non-picker)', date: '2026-10-03', amount: 64.2, from: 'BGN', to: 'EUR' },
    { name: 'Hanoi pho', date: '2026-10-03', amount: 310000, from: 'VND', to: 'GBP' },
    { name: 'CDMX tacos', date: '2026-12-30', amount: 785.5, from: 'MXN', to: 'USD' },
  ]
  const savedRateReceipts = [
    { name: 'Kept-rate Tokyo train', date: '2026-08-14', amount: 3200, from: 'JPY', to: 'USD', savedRate: computeExactCrossRate(oldDay1.rates, 'JPY', 'USD') },
    { name: 'Kept-rate London pub', date: '2026-10-03', amount: 48.6, from: 'GBP', to: 'USD', savedRate: computeExactCrossRate(oldDay2.rates, 'GBP', 'USD') },
  ]

  // Capture pre-switch cent totals and snapshot raw bytes.
  const preSwitchTotals = new Map()
  for (const r of archivedReceipts) {
    const q = await buildFxQuoteResponse({ from: r.from, to: r.to, date: r.date, store })
    assert.equal(q.resolutionKind, 'exact', `pre-switch ${r.name}`)
    preSwitchTotals.set(r.name, { rate: q.rate, cents: roundCents(r.amount * q.rate) })
  }
  const preSwitchSnapshots = new Map(
    [oldDay1.date, oldDay2.date, oldDay3.date].map((d) => [d, bucket.objects.get(`snapshots/${d}.json`).text])
  )

  // Publish two post-switch days using Frankfurter v2 with deliberately different new rates.
  // Also verify Day 1 -> Day 2 after switch succeeds with zero alerts even when the
  // prior er-api day carried legacy non-picker quarantine streaks (zwg/zwl, matching live R2).
  const priorLatestKey = `snapshots/${oldDay3.date}.json`
  const priorLatestObj = JSON.parse(bucket.objects.get(priorLatestKey).text)
  priorLatestObj.quarantinedStreaks = { zwg: 3, zwl: 3 }
  bucket.objects.get(priorLatestKey).text = JSON.stringify(priorLatestObj)
  preSwitchSnapshots.set(oldDay3.date, bucket.objects.get(priorLatestKey).text)

  const switchCaptures = []
  for (const [date, usd, jpy] of [['2026-12-31', 1.135, 179.5], ['2027-01-01', 1.142, 180.2]]) {
    const rows = makeFrankfurterV2Rows(date, { overrides: { USD: usd, JPY: jpy } })
    const res = await runCompactDailyPublish({
      now: new Date(`${date}T02:00:00Z`),
      fetchImpl: async () => Response.json(rows),
      store,
      requireFullArchiveSpan: false,
      capture: async (issue) => switchCaptures.push(issue),
    })
    assert.equal(res.status, 'published')
  }
  assert.deepEqual(
    switchCaptures.filter((c) => c.signal !== 'history_window_shorter_than_30_days'),
    [],
    'switching from er-api with legacy zwg/zwl streaks must emit zero quarantine errors on Day 1 and Day 2'
  )

  // Verify every old snapshot is byte-identical in R2 and every old receipt
  // converts to the exact same rate and cent total after the switch.
  for (const [date, rawBefore] of preSwitchSnapshots.entries()) {
    assert.equal(bucket.objects.get(`snapshots/${date}.json`).text, rawBefore, `old snapshot ${date} must never be rewritten`)
  }
  for (const r of archivedReceipts) {
    const q = await buildFxQuoteResponse({ from: r.from, to: r.to, date: r.date, store })
    const before = preSwitchTotals.get(r.name)
    assert.equal(q.resolutionKind, 'exact', `post-switch ${r.name}`)
    assert.equal(q.resolvedDate, r.date, `post-switch ${r.name} resolvedDate`)
    assert.ok(Object.is(q.rate, before.rate), `post-switch ${r.name} rate must be bit-identical`)
    assert.equal(roundCents(r.amount * q.rate), before.cents, `post-switch ${r.name} must match to the cent`)
  }
  for (const r of savedRateReceipts) {
    const q = await buildFxQuoteResponse({ from: r.from, to: r.to, date: r.date, store })
    assert.equal(
      roundCents(r.amount * r.savedRate),
      roundCents(r.amount * q.rate),
      `saved-rate receipt ${r.name} must match archived rate to the cent`
    )
  }
})

// --- Rule 5: No file in resplit-fx still names the retired public R2 domain ---

test('Rule 5: nothing in resplit-fx names the retired public R2 custom domain', () => {
  const forbidden = ['fx-archive', 'resplit', 'app'].join('.')
  const hits = []

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.git' || entry.name === 'node_modules') continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full)
      } else {
        const rel = path.relative(ROOT, full)
        const text = fs.readFileSync(full, 'utf8')
        if (text.includes(forbidden)) hits.push(rel)
      }
    }
  }
  walk(ROOT)
  assert.deepEqual(hits, [], `retired domain ${forbidden} still referenced in: ${hits.join(', ')}`)
})

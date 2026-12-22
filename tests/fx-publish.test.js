// Canonical compact-v2 R2 publisher, edge cross-rate 0-ULP parity, 47-case
// fx-rs oracle parity, CAS atomicity, anomaly quarantine, atomic range backfill,
// and legacy-to-R2 migration test suite (FBL-1968).
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.join(__dirname, '..')
const PUBLISH_FIXTURES = path.join(__dirname, 'fixtures', 'fx-publish')
const PARITY_DIR = path.join(__dirname, 'fixtures', 'parity')
const PARITY_SNAPSHOTS_DIR = path.join(PARITY_DIR, 'snapshots')
const PUBLISH_DATE = '2026-11-11'
const PRIOR_DATE = '2026-11-10'
const NOW = new Date(`${PUBLISH_DATE}T01:00:00.000Z`)
const ER_API_URL = 'https://open.er-api.com/v6/latest/EUR'
const FRANKFURTER_URL = 'https://api.frankfurter.app/latest?base=EUR'

const ER_API_TEXT = fs.readFileSync(path.join(PUBLISH_FIXTURES, `er-api-${PUBLISH_DATE}.json`), 'utf8')
const FRANKFURTER_TEXT = fs.readFileSync(path.join(PUBLISH_FIXTURES, `frankfurter-${PUBLISH_DATE}.json`), 'utf8')

const { computeExactCrossRate, computeExactCrossRates } = require('../scripts/lib/cross-rate')
const { normalizeRates } = require('../scripts/lib/sources')

function loadParitySnapshots() {
  return fs.readdirSync(PARITY_SNAPSHOTS_DIR)
    .filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name))
    .sort()
    .map((name) => JSON.parse(fs.readFileSync(path.join(PARITY_SNAPSHOTS_DIR, name), 'utf8')))
}

async function seedCompactStoreFromSnapshots(snapshots, { latestDate = null } = {}) {
  const { createMemoryR2Bucket, createR2ArchiveStore } = await import('../worker/src/fx-store.mjs')
  const { buildCompactPackage } = await import('../worker/src/fx-publish/compact-publish.mjs')

  const ordered = [...snapshots].sort((a, b) => a.date.localeCompare(b.date))
  const effectiveLatest = latestDate || ordered[ordered.length - 1].date
  const latestSnap = ordered.find((s) => s.date === effectiveLatest)
  const pkg = await buildCompactPackage({
    dateToday: effectiveLatest,
    latestRates: latestSnap.rates,
    archiveSnapshots: ordered,
    generatedAt: `${effectiveLatest}T01:00:00.000Z`,
  })

  const bucket = createMemoryR2Bucket()
  const store = createR2ArchiveStore(bucket)
  for (const snap of ordered) {
    const sha = pkg.snapshotDigests[snap.date]
    const body = snap.date === effectiveLatest
      ? pkg.snapshotText
      : JSON.stringify({
        schemaVersion: 2,
        date: snap.date,
        base: 'eur',
        rates: normalizeRates(snap.rates),
        ...(snap.coverage ? { coverage: snap.coverage } : {}),
        sha256: sha,
      })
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
  bucket.getLog.length = 0
  return { bucket, store, pkg }
}

function makeUpstreamFetch(routes) {
  return async (url) => {
    const key = String(url)
    if (Object.hasOwn(routes, key)) {
      return new Response(routes[key], {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response('not found', { status: 404 })
  }
}

test('0-ULP parity: edge computeExactCrossRate matches legacy 166x166 matrix bit-for-bit across all 27,556 pairs', () => {
  const latestSnap = JSON.parse(fs.readFileSync(path.join(PARITY_SNAPSHOTS_DIR, `${PUBLISH_DATE}.json`), 'utf8'))
  const rates = normalizeRates(latestSnap.rates)
  const codes = Object.keys(rates).sort()
  assert.ok(codes.length >= 160, `expected >= 160 currencies, got ${codes.length}`)

  let checkedPairs = 0
  for (const fromCode of codes) {
    const legacyTable = computeExactCrossRates(rates[fromCode], rates, fromCode)
    for (const toCode of codes) {
      const edgeRate = computeExactCrossRate(rates, fromCode, toCode)
      const legacyRate = legacyTable[toCode]
      assert.ok(
        Object.is(edgeRate, legacyRate),
        `Bit mismatch for ${fromCode}->${toCode}: edge=${edgeRate} legacy=${legacyRate}`
      )
      checkedPairs += 1
    }
  }
  assert.equal(checkedPairs, codes.length * codes.length)
})

test('fx-rs oracle parity: compact R2 FX_ARCHIVE matches all 47 quote-parity.v1.json cases byte-for-byte', async (t) => {
  const oracle = JSON.parse(fs.readFileSync(path.join(PARITY_DIR, 'quote-parity.v1.json'), 'utf8'))
  const snapshots = loadParitySnapshots()
  const { bucket } = await seedCompactStoreFromSnapshots(snapshots, { latestDate: oracle.latestDate })
  const { handleRequest } = await import('../worker/src/index.mjs')

  assert.equal(oracle.cases.length, 47)
  const RealDate = globalThis.Date
  try {
    for (const tc of oracle.cases) {
      const fixedNow = RealDate.parse(`${tc.today}T12:00:00.000Z`)
      globalThis.Date = class FixedDate extends RealDate {
        constructor(...args) {
          super(...(args.length === 0 ? [fixedNow] : args))
        }
        static now() {
          return fixedNow
        }
      }

      const response = await handleRequest(
        new Request(`https://fx.resplit.app/quote?${tc.query}`, {
          headers: { 'x-request-id': tc.requestId },
        }),
        { FX_ARCHIVE: bucket, FX_DISABLE_ISOLATE_CACHE: '1' }
      )
      const body = await response.text()
      assert.equal(response.status, tc.expected.status, `${tc.id}: status`)
      assert.equal(response.headers.get('cache-control'), tc.expected.cacheControl, `${tc.id}: cache-control`)
      assert.equal(response.headers.get('content-type'), tc.expected.contentType, `${tc.id}: content-type`)
      assert.equal(response.headers.get('x-request-id'), tc.expected.xRequestId, `${tc.id}: x-request-id`)
      assert.equal(body, tc.expected.body, `${tc.id}: body bytes differ`)
    }
  } finally {
    globalThis.Date = RealDate
  }
})

test('compact daily publish writes 6 objects (~4 KB snapshot), linearizes via immutable year + CAS manifest, and is strictly idempotent', async () => {
  const priorSnapshots = loadParitySnapshots().filter((s) => s.date <= PRIOR_DATE)
  const { bucket, store } = await seedCompactStoreFromSnapshots(priorSnapshots, { latestDate: PRIOR_DATE })
  const { runCompactDailyPublish } = await import('../worker/src/fx-publish/compact-publish.mjs')

  const captures = []
  const result = await runCompactDailyPublish({
    now: NOW,
    fetchImpl: makeUpstreamFetch({ [ER_API_URL]: ER_API_TEXT, [FRANKFURTER_URL]: FRANKFURTER_TEXT }),
    store,
    requireFullArchiveSpan: false,
    capture: async (issue) => captures.push(issue),
  })

  assert.equal(result.status, 'published')
  assert.equal(result.publishDate, PUBLISH_DATE)
  assert.equal(result.objectCount, 6)
  assert.ok(result.snapshotBytes < 10_000, `daily snapshot should be compact (~4-6 KB), got ${result.snapshotBytes} bytes`)
  assert.match(result.sha256, /^[0-9a-f]{64}$/)

  // Verify exact linearizable commit ordering:
  //   1. immutable daily snapshot + content-addressed immutable year
  //   2. ETag CAS archive-manifest.json (single atomic commit point)
  //   3. derived aliases (latest.json, unversioned archive-years/2026.json, meta.json)
  const writtenKeys = bucket.putLog.map((entry) => entry.key)
  assert.equal(writtenKeys.length, 6)
  assert.equal(writtenKeys[0], `snapshots/${PUBLISH_DATE}.json`)
  assert.match(writtenKeys[1], /^archive-years\/2026\.[0-9a-f]{16}\.json$/)
  assert.equal(writtenKeys[2], 'archive-manifest.json')
  assert.equal(writtenKeys[3], 'archive-years/2026.json')
  assert.equal(writtenKeys[4], 'meta.json')
  assert.equal(writtenKeys[5], 'latest.json')

  // Verify conditional writes on both immutable objects and CAS manifest.
  assert.deepEqual(bucket.putLog[0].onlyIf, { etagDoesNotMatch: '*' })
  assert.deepEqual(bucket.putLog[1].onlyIf, { etagDoesNotMatch: '*' })
  assert.ok(bucket.putLog[2].onlyIf?.etagMatches, 'manifest commit must use ETag CAS')

  // Second run is strictly idempotent (0 writes).
  bucket.putLog.length = 0
  const repeat = await runCompactDailyPublish({
    now: NOW,
    fetchImpl: makeUpstreamFetch({ [ER_API_URL]: ER_API_TEXT, [FRANKFURTER_URL]: FRANKFURTER_TEXT }),
    store,
    requireFullArchiveSpan: false,
    capture: async (issue) => captures.push(issue),
  })
  assert.equal(repeat.status, 'already_published')
  assert.equal(bucket.putLog.length, 0)
})

test('mid-write fault before manifest leaves archive untouched; post-manifest crash serves exact today and self-heals on retry', async () => {
  const priorSnapshots = loadParitySnapshots().filter((s) => s.date <= PRIOR_DATE)
  const { bucket, store } = await seedCompactStoreFromSnapshots(priorSnapshots, { latestDate: PRIOR_DATE })
  const { runCompactDailyPublish } = await import('../worker/src/fx-publish/compact-publish.mjs')
  const { buildFxQuoteResponse } = await import('../worker/src/fx-contract.mjs')

  // Fault 1: crash at archive-manifest.json CAS commit.
  bucket.failOnPutKey = 'archive-manifest.json'
  await assert.rejects(
    () => runCompactDailyPublish({
      now: NOW,
      fetchImpl: makeUpstreamFetch({ [ER_API_URL]: ER_API_TEXT, [FRANKFURTER_URL]: FRANKFURTER_TEXT }),
      store,
      requireFullArchiveSpan: false,
    }),
    /Injected R2 put failure on archive-manifest\.json/
  )

  // Manifest and prior reads stay 100% intact (no DigestMismatchError on prior year!).
  const afterFailure = await store.readManifest()
  assert.equal(afterFailure.manifest.latestDate, PRIOR_DATE)
  const priorQuote = await buildFxQuoteResponse({ from: 'USD', to: 'EUR', date: PRIOR_DATE, store })
  assert.equal(priorQuote.resolutionKind, 'exact')

  // Fault 2: retry commits manifest, then crashes before updating latest.json alias.
  bucket.failOnPutKey = 'latest.json'
  await assert.rejects(
    () => runCompactDailyPublish({
      now: NOW,
      fetchImpl: makeUpstreamFetch({ [ER_API_URL]: ER_API_TEXT, [FRANKFURTER_URL]: FRANKFURTER_TEXT }),
      store,
      requireFullArchiveSpan: false,
    }),
    /Injected R2 put failure on latest\.json/
  )

  // Live /quote for PUBLISH_DATE STILL resolves exact immediately via manifest -> immutable yearKey!
  const todayQuoteBeforeHeal = await buildFxQuoteResponse({ from: 'USD', to: 'EUR', date: PUBLISH_DATE, store })
  assert.equal(todayQuoteBeforeHeal.resolutionKind, 'exact')
  assert.equal(todayQuoteBeforeHeal.resolvedDate, PUBLISH_DATE)

  // Clear fault and retry: self-heals derived aliases without re-fetching upstream.
  bucket.failOnPutKey = null
  const recovered = await runCompactDailyPublish({
    now: NOW,
    fetchImpl: async () => { throw new Error('self-heal must not re-fetch upstream') },
    store,
    requireFullArchiveSpan: false,
  })
  assert.equal(recovered.status, 'published')
  const latestAfterHeal = await store.readLatest()
  assert.equal(latestAfterHeal.date, PUBLISH_DATE)
})

test('post-manifest crash on multi-year archive heals ALL committed years, meta.json, and latest.json last', async () => {
  const donor = loadParitySnapshots().find((s) => s.date === PRIOR_DATE)
  const twoYearSnapshots = [
    { date: '2025-12-31', base: 'eur', rates: normalizeRates(donor.rates) },
    ...loadParitySnapshots().filter((s) => s.date <= PRIOR_DATE),
  ]
  const { bucket, store } = await seedCompactStoreFromSnapshots(twoYearSnapshots, { latestDate: PRIOR_DATE })
  const { runCompactDailyPublish } = await import('../worker/src/fx-publish/compact-publish.mjs')

  // Simulate post-manifest crash before writing derived aliases; also corrupt prior year unversioned alias.
  bucket.objects.delete('archive-years/2025.json')
  bucket.failOnPutKey = 'latest.json'
  await assert.rejects(
    () => runCompactDailyPublish({
      now: NOW,
      fetchImpl: makeUpstreamFetch({ [ER_API_URL]: ER_API_TEXT, [FRANKFURTER_URL]: FRANKFURTER_TEXT }),
      store,
      requireFullArchiveSpan: false,
    }),
    /Injected R2 put failure on latest\.json/
  )

  bucket.failOnPutKey = null
  bucket.putLog.length = 0
  const healed = await runCompactDailyPublish({
    now: NOW,
    fetchImpl: async () => { throw new Error('self-heal must not re-fetch upstream') },
    store,
    requireFullArchiveSpan: false,
  })
  assert.equal(healed.status, 'published')
  assert.deepEqual(bucket.putLog.map((p) => p.key), [
    'archive-years/2025.json',
    'archive-years/2026.json',
    'meta.json',
    'latest.json',
  ])
  assert.ok(bucket.objects.has('archive-years/2025.json'), 'prior year alias must be restored by self-heal')
})

test('runCompactRangeBackfill writes year -> meta -> latest LAST and self-heals after crash before latest.json', async () => {
  const priorSnapshots = loadParitySnapshots().filter((s) => s.date <= PRIOR_DATE)
  const { bucket, store } = await seedCompactStoreFromSnapshots(priorSnapshots, { latestDate: PRIOR_DATE })
  const { runCompactRangeBackfill } = await import('../worker/src/fx-publish/compact-publish.mjs')
  const { buildFxQuoteResponse } = await import('../worker/src/fx-contract.mjs')

  bucket.failOnPutKey = 'latest.json'
  await assert.rejects(
    () => runCompactRangeBackfill({
      days: [{
        kind: 'saved_upstream',
        date: PUBLISH_DATE,
        generatedAt: NOW,
        erApiText: ER_API_TEXT,
        frankfurterText: FRANKFURTER_TEXT,
      }],
      store,
      today: PUBLISH_DATE,
    }),
    /Injected R2 put failure on latest\.json/
  )

  // Verify year alias and meta.json committed BEFORE latest.json failed.
  const keysBeforeCrash = bucket.putLog.map((p) => p.key)
  const manifestIdx = keysBeforeCrash.indexOf('archive-manifest.json')
  const yearAliasIdx = keysBeforeCrash.indexOf('archive-years/2026.json')
  const metaIdx = keysBeforeCrash.indexOf('meta.json')
  assert.ok(manifestIdx >= 0 && yearAliasIdx > manifestIdx && metaIdx > yearAliasIdx)

  // Live /quote for PUBLISH_DATE still serves exact via archive-manifest.json!
  const q = await buildFxQuoteResponse({ from: 'USD', to: 'EUR', date: PUBLISH_DATE, store })
  assert.equal(q.resolutionKind, 'exact')
  assert.equal(q.resolvedDate, PUBLISH_DATE)

  // Retry self-heals latest.json cleanly.
  bucket.failOnPutKey = null
  bucket.putLog.length = 0
  const healed = await runCompactRangeBackfill({
    days: [{
      kind: 'saved_upstream',
      date: PUBLISH_DATE,
      generatedAt: NOW,
      erApiText: ER_API_TEXT,
      frankfurterText: FRANKFURTER_TEXT,
    }],
    store,
    today: PUBLISH_DATE,
  })
  assert.equal(healed.status, 'published')
  assert.equal(bucket.putLog.at(-1).key, 'latest.json')
  assert.equal((await store.readLatest()).date, PUBLISH_DATE)
})

test('concurrent writer racing archive-manifest.json fails closed via ETag CAS without clobbering winner', async () => {
  const priorSnapshots = loadParitySnapshots().filter((s) => s.date <= PRIOR_DATE)
  const { bucket, store } = await seedCompactStoreFromSnapshots(priorSnapshots, { latestDate: PRIOR_DATE })
  const { ManifestConflictError } = await import('../worker/src/fx-store.mjs')
  const { runCompactDailyPublish } = await import('../worker/src/fx-publish/compact-publish.mjs')

  let raced = false
  bucket.onBeforePut = async (key) => {
    if (key === 'archive-manifest.json' && !raced) {
      raced = true
      // Simulate a concurrent writer committing archive-manifest.json first.
      const prev = bucket.objects.get('archive-manifest.json')
      bucket.objects.set('archive-manifest.json', { ...prev, etag: 'concurrent-writer-etag' })
    }
  }

  await assert.rejects(
    () => runCompactDailyPublish({
      now: NOW,
      fetchImpl: makeUpstreamFetch({ [ER_API_URL]: ER_API_TEXT, [FRANKFURTER_URL]: FRANKFURTER_TEXT }),
      store,
      requireFullArchiveSpan: false,
    }),
    (err) => err instanceof ManifestConflictError
  )
  assert.equal(bucket.objects.get('archive-manifest.json').etag, 'concurrent-writer-etag')
  const manifest = await store.readManifest()
  assert.equal(manifest.manifest.latestDate, PRIOR_DATE)
  const latest = await store.readLatest()
  assert.equal(latest.date, PRIOR_DATE, 'failed CAS writer must not have touched latest.json')
})

test('isolate RAM cache serves warm /quote and /history with zero extra R2 reads and invalidates on digest change', async () => {
  const snapshots = loadParitySnapshots()
  const { bucket, store } = await seedCompactStoreFromSnapshots(snapshots, { latestDate: PUBLISH_DATE })
  const { createCachedArchiveStore } = await import('../worker/src/fx-store.mjs')
  const { buildFxQuoteResponse, buildFxHistoryResponse } = await import('../worker/src/fx-contract.mjs')

  let clockMs = Date.parse('2026-11-11T12:00:00Z')
  const cachedStore = createCachedArchiveStore(store, {
    manifestTtlMs: 60_000,
    latestTtlMs: 60_000,
    now: () => clockMs,
  })

  // Cold historical quote loads manifest + 2026 year once.
  const q1 = await buildFxQuoteResponse({ from: 'USD', to: 'EUR', date: '2026-11-10', store: cachedStore })
  const readsAfterFirst = bucket.getLog.length
  assert.equal(q1.resolutionKind, 'exact')
  assert.equal(cachedStore.stats.manifestMisses, 1)
  assert.equal(cachedStore.stats.yearMisses, 1)

  // Warm historical quote & history hit RAM with 0 additional R2 gets.
  const q2 = await buildFxQuoteResponse({ from: 'AED', to: 'JPY', date: '2026-11-10', store: cachedStore })
  const h1 = await buildFxHistoryResponse({ from: 'USD', to: 'EUR', start: '2026-11-09', end: '2026-11-11', store: cachedStore })
  assert.equal(q2.resolutionKind, 'exact')
  assert.equal(h1.points.length, 3)
  assert.equal(bucket.getLog.length, readsAfterFirst, 'warm edge queries must perform 0 R2 reads')
  assert.ok(cachedStore.stats.manifestHits >= 2)
  assert.ok(cachedStore.stats.yearHits >= 2)

  // Advance clock past TTL -> manifest refreshes, immutable year digest still hits year cache!
  clockMs += 61_000
  const q3 = await buildFxQuoteResponse({ from: 'GBP', to: 'USD', date: '2026-11-10', store: cachedStore })
  assert.equal(q3.resolutionKind, 'exact')
  assert.equal(cachedStore.stats.manifestMisses, 2)
  assert.equal(cachedStore.stats.yearMisses, 1, 'unchanged yearDigest must stay cached across manifest TTL refresh')
})

test('non-core anomaly quarantines on day 1 and is withheld on consecutive day 2; core currency refuses immediately', async () => {
  const priorSnapshots = loadParitySnapshots().filter((s) => s.date <= PRIOR_DATE)
  const { store } = await seedCompactStoreFromSnapshots(priorSnapshots, { latestDate: PRIOR_DATE })
  const { runCompactDailyPublish } = await import('../worker/src/fx-publish/compact-publish.mjs')

  // Core currency jump (USD 5x) MUST refuse on day 1 with 0 writes.
  const coreBad = JSON.parse(ER_API_TEXT)
  coreBad.rates.USD = coreBad.rates.USD * 5
  await assert.rejects(
    () => runCompactDailyPublish({
      now: NOW,
      fetchImpl: makeUpstreamFetch({ [ER_API_URL]: JSON.stringify(coreBad), [FRANKFURTER_URL]: FRANKFURTER_TEXT }),
      store,
      requireFullArchiveSpan: false,
    }),
    /rate-sanity|cross-source/
  )
  assert.equal((await store.readManifest()).manifest.latestDate, PRIOR_DATE)

  // Non-core currency jump (ZWG 5x) quarantines on day 1 and carries forward prior rate.
  const nonCoreBad = JSON.parse(ER_API_TEXT)
  const priorSnap = priorSnapshots.find((s) => s.date === PRIOR_DATE)
  const priorZwg = priorSnap.rates.zwg
  nonCoreBad.rates.ZWG = priorZwg * 5
  const day1Captures = []
  const day1 = await runCompactDailyPublish({
    now: NOW,
    fetchImpl: makeUpstreamFetch({ [ER_API_URL]: JSON.stringify(nonCoreBad), [FRANKFURTER_URL]: FRANKFURTER_TEXT }),
    store,
    requireFullArchiveSpan: false,
    capture: async (issue) => day1Captures.push(issue),
  })
  assert.equal(day1.status, 'published')
  assert.ok(day1Captures.some((c) => c.signal === 'fx_rate_anomaly_quarantined' && c.level === 'warn'))
  const savedDay1 = await store.readSnapshot(PUBLISH_DATE)
  assert.equal(savedDay1.rates.zwg, priorZwg)
  assert.equal(savedDay1.quarantinedStreaks.zwg, 1)

  // Day 2 consecutive jump on ZWG: the rest publish, ZWG is left out, not carried.
  const day2Date = '2026-11-12'
  const day2Er = JSON.parse(ER_API_TEXT)
  day2Er.time_last_update_utc = 'Thu, 12 Nov 2026 00:02:32 +0000'
  day2Er.rates.ZWG = priorZwg * 5
  const day2Frank = JSON.parse(FRANKFURTER_TEXT)
  day2Frank.date = day2Date
  const day2Captures = []
  await runCompactDailyPublish({
    now: new Date(`${day2Date}T01:00:00.000Z`),
    fetchImpl: makeUpstreamFetch({ [ER_API_URL]: JSON.stringify(day2Er), [FRANKFURTER_URL]: JSON.stringify(day2Frank) }),
    store,
    requireFullArchiveSpan: false,
    capture: async (issue) => day2Captures.push(issue),
  })
  assert.ok(day2Captures.some((c) => c.signal === 'fx_rate_quarantine_escalated' && c.level === 'error'))
  const savedDay2 = await store.readSnapshot(day2Date)
  assert.equal(Object.hasOwn(savedDay2.rates, 'zwg'), false)
  assert.equal(savedDay2.quarantinedStreaks.zwg, 2)
})

test('atomic multi-date range backfill inserts historical gaps without moving latest.json backward', async () => {
  const snapshots = loadParitySnapshots()
  const { bucket, store } = await seedCompactStoreFromSnapshots(snapshots, { latestDate: PUBLISH_DATE })
  const { runCompactRangeBackfill } = await import('../worker/src/fx-publish/compact-publish.mjs')

  const donor = snapshots.find((s) => s.date === '2026-10-12')
  const donorRates = normalizeRates(donor.rates)
  const withheldCode = 'zwl'
  const recoveryRates = Object.fromEntries(Object.entries(donorRates).filter(([k]) => k !== withheldCode))
  const dispositions = Object.keys(donorRates).sort().map((code) => (
    code === withheldCode
      ? { action: 'withhold', code, reason: 'Absent from dated ECB recovery source' }
      : { action: 'include', code, reason: 'Present in dated source' }
  ))

  const latestBefore = await store.readLatest()
  const result = await runCompactRangeBackfill({
    days: [
      {
        kind: 'recovery',
        date: '2026-10-13',
        rates: recoveryRates,
        coverage: {
          complete: false,
          dispositions,
          planSha256: 'a'.repeat(64),
          source: {
            base: 'eur',
            date: '2026-10-13',
            retrievedAt: '2026-11-12T00:00:00Z',
            sha256: 'b'.repeat(64),
            url: 'https://example.test/rates/2026-10-13.json',
          },
        },
      },
      {
        kind: 'recovery',
        date: '2026-10-12', // already published -> must be skipped without overwriting!
        rates: recoveryRates,
        coverage: {
          complete: false,
          dispositions,
          planSha256: 'a'.repeat(64),
          source: {
            base: 'eur',
            date: '2026-10-12',
            retrievedAt: '2026-11-12T00:00:00Z',
            sha256: 'b'.repeat(64),
            url: 'https://example.test/rates/2026-10-12.json',
          },
        },
      },
    ],
    store,
    today: '2026-11-12',
  })

  assert.equal(result.status, 'published')
  assert.deepEqual(result.appliedDates, ['2026-10-13'])
  assert.deepEqual(result.skippedDates, ['2026-10-12'])
  assert.equal(result.advancedLatest, false)
  assert.ok(!bucket.putLog.some((p) => p.key === 'latest.json'), 'historical insert must not touch latest.json')

  const latestAfter = await store.readLatest()
  assert.equal(latestAfter.date, latestBefore.date)
  assert.equal(latestAfter.sha256, latestBefore.sha256)

  const manifest = (await store.readManifest()).manifest
  assert.ok(manifest.availableDates.includes('2026-10-13'))
  const incomplete = manifest.incompleteDates.find((entry) => entry.date === '2026-10-13')
  assert.deepEqual(incomplete, { date: '2026-10-13', absentCodes: ['zwl'], partialRecovery: true })
})

test('migrateLegacyPagesToCompactStore migrates legacy Pages layout to R2 with 0-ULP parity and identical Worker responses', async () => {
  const snapshots = loadParitySnapshots()
  const latestSnap = snapshots.find((s) => s.date === PUBLISH_DATE)
  const latestRates = normalizeRates(latestSnap.rates)

  const byYear = {}
  for (const s of snapshots) {
    const y = s.date.slice(0, 4)
    byYear[y] ??= { year: y, base: 'eur', snapshots: [] }
    byYear[y].snapshots.push({ date: s.date, rates: normalizeRates(s.rates) })
  }
  const legacyManifest = {
    generatedAt: `${PUBLISH_DATE}T01:00:00.000Z`,
    base: 'eur',
    earliestDate: snapshots[0].date,
    latestDate: PUBLISH_DATE,
    availableDates: snapshots.map((s) => s.date),
    gapCount: 0,
    supportedCurrencies: Object.keys(latestRates).sort(),
  }
  const legacyUsd = {
    date: PUBLISH_DATE,
    from: 'usd',
    rates: computeExactCrossRates(latestRates.usd, latestRates, 'usd'),
  }

  const legacyBase = 'https://resplit-currency-api.pages.dev'
  const legacyFetch = async (url) => {
    const s = String(url)
    if (s === `${legacyBase}/archive-manifest.min.json`) return Response.json(legacyManifest)
    if (s === `${legacyBase}/latest/usd.json`) return Response.json(legacyUsd)
    if (s === `${legacyBase}/snapshots/base-rates.min.json`) {
      return Response.json({ date: PUBLISH_DATE, base: 'eur', rates: latestRates, publishedSource: 'er-api', stale: false, sources: [{ source: 'er-api', date: PUBLISH_DATE }] })
    }
    const m = s.match(/\/archive-years\/(\d{4})\.min\.json$/)
    if (m && byYear[m[1]]) return Response.json(byYear[m[1]])
    return new Response('not found', { status: 404 })
  }

  const { createMemoryR2Bucket, createR2ArchiveStore } = await import('../worker/src/fx-store.mjs')
  const { migrateLegacyPagesToCompactStore } = await import('../worker/src/fx-publish/compact-publish.mjs')
  const { buildFxQuoteResponse, buildFxHistoryResponse } = await import('../worker/src/fx-contract.mjs')

  const bucket = createMemoryR2Bucket()
  const store = createR2ArchiveStore(bucket)
  const migrated = await migrateLegacyPagesToCompactStore({
    legacyBaseUrl: legacyBase,
    fetchImpl: legacyFetch,
    store,
  })

  assert.equal(migrated.status, 'migrated')
  assert.equal(migrated.latestDate, PUBLISH_DATE)
  assert.equal(migrated.snapshotCount, snapshots.length)
  assert.equal(migrated.verifiedParityPairs, Object.keys(latestRates).length)
  const manifestIdx = bucket.putLog.findIndex((entry) => entry.key === 'archive-manifest.json')
  assert.ok(manifestIdx > snapshots.length, 'archive-manifest.json must commit after all immutable snapshots and year bundles')
  assert.ok(
    bucket.putLog.slice(0, manifestIdx).every((entry) => entry.key.startsWith('snapshots/') || /^archive-years\/\d{4}\.[0-9a-f]{16}\.json$/.test(entry.key)),
    'only immutable snapshots and immutable year bundles may precede archive-manifest.json'
  )
  assert.deepEqual(
    bucket.putLog.slice(manifestIdx + 1).map((entry) => entry.key),
    ['archive-years/2025.json', 'archive-years/2026.json', 'meta.json', 'latest.json'],
    'derived aliases must write year -> meta -> latest LAST'
  )

  // Compare Worker /quote and /history output: R2 compact vs legacy HTTP must be identical!
  const [compactQuote, legacyQuote] = await Promise.all([
    buildFxQuoteResponse({ from: 'USD', to: 'JPY', date: '2026-11-10', store }),
    buildFxQuoteResponse({ from: 'USD', to: 'JPY', date: '2026-11-10', baseUrl: legacyBase, fetchImpl: legacyFetch, storageFormat: 'legacy' }),
  ])
  assert.deepEqual(compactQuote, legacyQuote)

  const [compactHistory, legacyHistory] = await Promise.all([
    buildFxHistoryResponse({ from: 'AED', to: 'USD', start: '2026-10-11', end: '2026-11-11', store }),
    buildFxHistoryResponse({ from: 'AED', to: 'USD', start: '2026-10-11', end: '2026-11-11', baseUrl: legacyBase, fetchImpl: legacyFetch, storageFormat: 'legacy' }),
  ])
  assert.deepEqual(compactHistory, legacyHistory)

  // Tampered or path-traversing yearKeys in manifest must fail closed.
  await assert.rejects(
    () => store.readYear('2026', { objectKey: '../secrets.json' }),
    /Unsafe FX archive year key/
  )
  await assert.rejects(
    () => store.readYear('2026', { objectKey: 'archive-years/2025.json' }),
    /Unsafe FX archive year key/
  )

  // Explicit FX_STORAGE_FORMAT=legacy must override even a bound FX_ARCHIVE R2 bucket for instant rollback.
  const { handleRequest } = await import('../worker/src/index.mjs')
  const originalFetch = global.fetch
  let legacyHitCount = 0
  global.fetch = async (url) => {
    legacyHitCount += 1
    return legacyFetch(url)
  }
  try {
    bucket.getLog.length = 0
    const res = await handleRequest(
      new Request('https://fx.resplit.app/quote?from=USD&to=JPY&date=2026-11-10'),
      { FX_ARCHIVE: bucket, FX_STORAGE_FORMAT: 'legacy', ASSET_BASE_URL: legacyBase }
    )
    assert.equal(res.status, 200)
    assert.equal(bucket.getLog.length, 0, 'FX_STORAGE_FORMAT=legacy must bypass bound FX_ARCHIVE R2 bucket')
    assert.ok(legacyHitCount >= 1, 'FX_STORAGE_FORMAT=legacy must serve from legacy HTTP base URL')
  } finally {
    global.fetch = originalFetch
  }
})

// FBL-2180: the store holds `days` earlier days, and the lira differs every day.
async function publishAfter(days) {
  const { runCompactDailyPublish } = await import('../worker/src/fx-publish/compact-publish.mjs')
  const rates = normalizeRates(JSON.parse(ER_API_TEXT).rates)
  const snapshots = Array.from({ length: days }, (_, index) => {
    const offset = days - index
    const date = new Date(Date.parse(PUBLISH_DATE) - offset * 86_400_000).toISOString().slice(0, 10)
    return { date, rates: { ...rates, try: rates.try * (1 - offset / 10_000) } }
  })
  const { store } = await seedCompactStoreFromSnapshots(snapshots)
  const result = await runCompactDailyPublish({
    now: NOW,
    fetchImpl: makeUpstreamFetch({ [ER_API_URL]: ER_API_TEXT, [FRANKFURTER_URL]: FRANKFURTER_TEXT }),
    store,
  })
  assert.equal(result.status, 'published')
  const { availableDates } = (await store.readManifest()).manifest
  return { store, snapshots, availableDates }
}

test('FBL-2180: a publish keeps every day of an 18-month archive, and an old trip still converts at its own day', async () => {
  const { buildFxQuoteResponse } = await import('../worker/src/fx-contract.mjs')
  const { store, snapshots, availableDates } = await publishAfter(548)
  assert.deepEqual(availableDates, [...snapshots.map(({ date }) => date), PUBLISH_DATE])

  const quote = (to, date) => buildFxQuoteResponse({ from: 'TRY', to, date, store })
  for (const { date, rates } of [snapshots[0], snapshots[148], snapshots[152]]) {
    const home = await quote('USD', date)
    assert.deepEqual([home.resolutionKind, home.resolvedDate, home.rate], ['exact', date, computeExactCrossRate(rates, 'try', 'usd')])
    assert.equal((await quote('GBP', date)).resolutionKind, 'exact')
    assert.deepEqual(await quote('USD', date), home)
  }
})

// FBL-2228: ten years of made-up days ending on `end`, with a gap a year, a leap day and a lira that differs every day.
function tenYearsOfDays(rates, end, days) {
  return Array.from({ length: days }, (_, index) => {
    const offset = days - 1 - index
    const date = new Date(Date.parse(end) - offset * 86_400_000).toISOString().slice(0, 10)
    return { date, rates: { ...rates, try: rates.try * (1 - offset / 10_000) } }
  }).filter(({ date }) => !date.endsWith('-08-03'))
}

// The upstream answers for a later night: the same tables, dated that day, with that day's lira.
function upstreamOn(date, lira) {
  const erApi = JSON.parse(ER_API_TEXT)
  const seconds = Date.parse(date) / 1000
  return {
    [ER_API_URL]: JSON.stringify({ ...erApi, time_last_update_unix: seconds, time_last_update_utc: new Date(date).toUTCString(), rates: { ...erApi.rates, TRY: lira } }),
    [FRANKFURTER_URL]: JSON.stringify({ ...JSON.parse(FRANKFURTER_TEXT), date, rates: { ...JSON.parse(FRANKFURTER_TEXT).rates, TRY: lira } }),
  }
}

test('FBL-2228: at ten years, nightly publishes drop exactly the oldest day and every kept day converts at its own rate', async (t) => {
  const { buildFxQuoteResponse } = await import('../worker/src/fx-contract.mjs')
  const { runCompactDailyPublish } = await import('../worker/src/fx-publish/compact-publish.mjs')
  const days = tenYearsOfDays(normalizeRates(JSON.parse(ER_API_TEXT).rates), '2036-02-27', 3655)
  const { bucket, store } = await seedCompactStoreFromSnapshots(days)
  const liraOn = new Map(days.map(({ date, rates }) => [date, rates.try]))
  const captures = []
  // 1 March is skipped: a missed night must not cost any other day.
  for (const [index, night] of ['2036-02-28', '2036-02-29', '2036-03-02'].entries()) {
    const lira = liraOn.get('2036-02-27') * (1 + (index + 1) / 1000)
    liraOn.set(night, lira)
    bucket.putLog.length = 0
    bucket.getLog.length = 0
    const result = await runCompactDailyPublish({
      now: new Date(`${night}T01:00:00.000Z`),
      fetchImpl: makeUpstreamFetch(upstreamOn(night, lira)),
      store,
      capture: async (issue) => captures.push(issue.signal),
    })
    assert.equal(result.status, 'published')
    const oldest = new Date(Date.parse(night) - 3654 * 86_400_000).toISOString().slice(0, 10)
    const { manifest } = await store.readManifest()
    assert.deepEqual(manifest.availableDates, [...liraOn.keys()].filter((date) => date >= oldest))
    assert.ok(bucket.putLog.length <= 8, `${bucket.putLog.length} writes`)
    assert.ok(bucket.getLog.length <= 20, `${bucket.getLog.length} reads`)
  }
  assert.deepEqual(captures.filter((signal) => signal !== 'history_window_shorter_than_30_days'), [])

  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2036-03-02T12:00:00.000Z') })
  const quote = (date) => buildFxQuoteResponse({ from: 'EUR', to: 'TRY', date, store })
  // 2026-03-01 is the hardest receipt: three leap days before its tenth anniversary, which is still 1 March in the
  // Americas when the 2 March rates are out.
  for (const date of ['2026-03-01', '2028-02-29', '2032-02-29', '2035-12-31', '2036-02-29']) {
    const { resolutionKind, resolvedDate, rate } = await quote(date)
    assert.deepEqual([resolutionKind, resolvedDate, rate], ['exact', date, liraOn.get(date)])
  }
  // A day past ten years, and a missed night, are never passed off as exact.
  assert.equal((await quote('2026-02-28')).resolutionKind, 'today_fallback')
  assert.deepEqual(((q) => [q.resolutionKind, q.resolvedDate])(await quote('2036-03-01')), ['prior_day_fallback', '2036-02-29'])
  for (const [key, { text }] of bucket.objects) assert.ok(text.length < 10 * 1024 * 1024, `${key} is ${text.length} bytes; the reader stops at 10 MiB`)
})

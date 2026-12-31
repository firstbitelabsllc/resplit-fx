const test = require('node:test')
const assert = require('node:assert/strict')

function makeRates(overrides = {}) {
  const { APP_PICKER_CURRENCIES } = require('../scripts/lib/sources')
  const rates = {}
  for (let i = 0; i < APP_PICKER_CURRENCIES.length; i += 1) {
    const code = APP_PICKER_CURRENCIES[i]
    rates[code] = code === 'eur' ? 1 : 1.1 + i * 0.25
  }
  for (let i = 0; i < 60; i += 1) {
    const a = String.fromCharCode(97 + Math.floor(i / 26))
    const b = String.fromCharCode(97 + (i % 26))
    rates[`x${a}${b}`] = 10 + i
  }
  return { ...rates, ...overrides }
}

test('fx-store: R2 putSnapshotImmutable is idempotent for identical content and refuses conflicting overwrites', async () => {
  const {
    ImmutableSnapshotConflictError,
    ManifestConflictError,
    DigestMismatchError,
    computeSnapshotSha256,
    createMemoryR2Bucket,
    createR2ArchiveStore,
  } = await import('../worker/src/fx-store.mjs')

  const bucket = createMemoryR2Bucket()
  const store = createR2ArchiveStore(bucket)
  const rates = { eur: 1, usd: 1.08 }
  const sha = await computeSnapshotSha256({ date: '2026-12-21', base: 'eur', rates })
  const body = JSON.stringify({ schemaVersion: 2, date: '2026-12-21', base: 'eur', rates, sha256: sha })

  const first = await store.putSnapshotImmutable('2026-12-21', body, sha)
  assert.equal(first.written, true)

  // Exact same digest is strictly idempotent.
  const retry = await store.putSnapshotImmutable('2026-12-21', body, sha)
  assert.equal(retry.written, false)
  assert.equal(retry.existing, true)

  // Different rates for the same date MUST fail closed with ImmutableSnapshotConflictError.
  const alteredRates = { eur: 1, usd: 1.09 }
  const alteredSha = await computeSnapshotSha256({ date: '2026-12-21', base: 'eur', rates: alteredRates })
  await assert.rejects(
    () => store.putSnapshotImmutable('2026-12-21', JSON.stringify({ date: '2026-12-21', base: 'eur', rates: alteredRates, sha256: alteredSha }), alteredSha),
    (err) => err instanceof ImmutableSnapshotConflictError && err.code === 'IMMUTABLE_SNAPSHOT_CONFLICT'
  )

  // ETag CAS on manifest commit rejects concurrent writers.
  const committed = await store.commitManifest(JSON.stringify({ latestDate: '2026-12-21', availableDates: ['2026-12-21'], supportedCurrencies: ['eur', 'usd'] }), { expectedEtag: null })
  assert.ok(committed.etag)
  await assert.rejects(
    () => store.commitManifest(JSON.stringify({ latestDate: '2026-12-22', availableDates: ['2026-12-21', '2026-12-22'], supportedCurrencies: ['eur', 'usd'] }), { expectedEtag: 'stale-etag' }),
    (err) => err instanceof ManifestConflictError && err.code === 'MANIFEST_CONFLICT'
  )

  // Tampered snapshot digest fails closed on read.
  bucket.objects.set('latest.json', {
    text: JSON.stringify({ schemaVersion: 2, date: '2026-12-21', base: 'eur', rates: { eur: 1, usd: 9.99 }, sha256: sha }),
    etag: 'tampered',
    size: 120,
  })
  await assert.rejects(
    () => store.readLatest(),
    (err) => err instanceof DigestMismatchError && err.code === 'DIGEST_MISMATCH'
  )
})

test('reconcile: createFetchJson applies default timeout and labels TimeoutError as FETCH_TIMEOUT', async () => {
  const { createFetchJson } = await import('../worker/src/fx-publish/reconcile.mjs')
  let seenSignal = null
  const fetchJson = createFetchJson(async (_url, init) => {
    seenSignal = init.signal
    throw new DOMException('timed out', 'TimeoutError')
  }, { defaultTimeoutMs: 1234 })

  await assert.rejects(
    () => fetchJson('https://example.invalid/rates'),
    (error) => {
      assert.equal(error.code, 'FETCH_TIMEOUT')
      assert.match(error.message, /timed out after 1234ms/)
      return true
    },
  )
  assert.ok(seenSignal instanceof AbortSignal)
})

test('reconcile: quarantines non-core anomaly on day 1 and withholds it with an error alert on consecutive day 2', async () => {
  const { fetchReconciledRates } = await import('../worker/src/fx-publish/reconcile.mjs')
  const priorRates = makeRates({ xaa: 10 })
  const anomalousRates = makeRates({ xaa: 35 }) // 3.5x jump on non-core code

  const makeFetch = () => async (url) => {
    if (String(url).includes('frankfurter.dev')) {
      return Object.entries(anomalousRates)
        .filter(([code]) => code !== 'eur')
        .map(([code, rate]) => ({
          date: '2026-11-10',
          base: 'EUR',
          quote: code.toUpperCase(),
          rate,
        }))
    }
    throw new Error(`unexpected URL: ${url}`)
  }

  // Day 1: no prior streak -> carries forward prior rate with warn and records streak = 1.
  const day1Captures = []
  const day1 = await fetchReconciledRates({
    publishDate: '2026-11-10',
    archive: {
      listDates: () => ['2026-11-09'],
      loadRecord: (d) => d === '2026-11-09' ? { rates: priorRates, coverage: {} } : null,
    },
    priorPublishedSource: 'frankfurter-v2',
    fetchJson: makeFetch(),
    capture: async (ev) => { day1Captures.push(ev) },
  })
  assert.equal(day1.rates.xaa, 10)
  assert.equal(day1.reconciliation.quarantinedStreaks.xaa, 1)
  assert.equal(day1.reconciliation.quarantinedAnomalies[0].code, 'xaa')
  assert.ok(day1Captures.some((c) => c.signal === 'fx_rate_anomaly_quarantined' && c.level === 'warn'))

  // Day 2: a prior streak of 1 -> the currency is left out, not carried, and the alert is an error.
  const day2Captures = []
  const day2 = await fetchReconciledRates({
    publishDate: '2026-11-10',
    archive: {
      listDates: () => ['2026-11-09'],
      loadRecord: (d) => d === '2026-11-09' ? { rates: priorRates } : null,
    },
    priorQuarantinedStreaks: { xaa: 1 },
    priorPublishedSource: 'frankfurter-v2',
    fetchJson: makeFetch(),
    capture: async (ev) => { day2Captures.push(ev) },
  })
  assert.equal(Object.hasOwn(day2.rates, 'xaa'), false)
  assert.equal(Object.keys(day2.rates).length, Object.keys(day1.rates).length - 1)
  assert.equal(day2.reconciliation.quarantinedStreaks.xaa, 2)
  const escalated = day2Captures.find((c) => c.signal === 'fx_rate_quarantine_escalated' && c.level === 'error')
  assert.match(escalated.error.message, /xaa \(day 2\).*refusing silent carry-forward/)
})

test('fx-contract: enforces fetch timeout, rejects oversized content-length, and rejects malformed manifest', async () => {
  const { buildFxHistoryResponse, MAX_FX_JSON_BYTES } = await import('../worker/src/fx-contract.mjs')

  let capturedSignal = null
  await assert.rejects(
    () => buildFxHistoryResponse({
      from: 'USD',
      to: 'EUR',
      start: '2026-11-01',
      end: '2026-11-02',
      baseUrl: 'https://assets.example',
      fetchImpl: async (_url, init) => {
        capturedSignal = init.signal
        return new Response('{}', {
          status: 200,
          headers: { 'content-length': String(MAX_FX_JSON_BYTES + 1) },
        })
      },
    }),
    /Fetch payload too large/,
  )
  assert.ok(capturedSignal instanceof AbortSignal)

  await assert.rejects(
    () => buildFxHistoryResponse({
      from: 'USD',
      to: 'EUR',
      start: '2026-11-01',
      end: '2026-11-02',
      baseUrl: 'https://assets.example',
      fetchImpl: async () => Response.json({ bogus: true }),
    }),
    /Malformed FX archive manifest/,
  )
})

test('fx-diagnostics & fx-canary: missing archiveLatestDate or empty pairs/dates never pass vacuously', async () => {
  const { buildFxCoverageReport } = await import('../worker/src/fx-diagnostics.mjs')
  const { runFxCanary } = await import('../worker/src/fx-canary.mjs')

  // Manifest with latestDate: null must NOT report lag 0 / quoteMismatchCount 0.
  const report = await buildFxCoverageReport({
    from: 'EUR',
    to: 'USD',
    days: 2,
    anchorDate: '2026-11-10',
    baseUrl: 'https://assets.example',
    fetchImpl: async (url) => {
      if (String(url).endsWith('/archive-manifest.json')) {
        return Response.json({
          earliestDate: '2026-11-10',
          latestDate: null,
          availableDates: ['2026-11-10'],
          gapCount: 0,
          supportedCurrencies: ['eur', 'usd'],
        })
      }
      if (String(url).endsWith('/archive-years/2026.json')) {
        return Response.json({
          year: '2026',
          base: 'eur',
          snapshots: [{ date: '2026-11-10', base: 'eur', rates: { eur: 1, usd: 1.1 } }],
        })
      }
      throw new Error(`unexpected ${url}`)
    },
  })
  assert.equal(report.freshness.archiveLatestLagDays, null)
  assert.equal(report.freshness.staleAgainstAnchor, true)
  assert.ok(report.quoteMismatchCount >= 1)
  assert.ok(report.signals.includes('archive_latest_date_missing'))
  assert.ok(report.signals.includes('archive_anchor_stale'))

  // Empty pairs or empty anchorDates must fail loudly.
  const emptyPairs = await runFxCanary({ pairs: [], anchorDates: ['2026-11-10'] })
  assert.equal(emptyPairs.ok, false)
  assert.equal(emptyPairs.failureCount, 1)

  const emptyDates = await runFxCanary({ pairs: [{ from: 'EUR', to: 'USD' }], anchorDates: [] })
  assert.equal(emptyDates.ok, false)
  assert.equal(emptyDates.failureCount, 1)

  // Report claiming quoteMismatchCount: 0 with invalid rate (0) must still fail loudly.
  const badRate = await runFxCanary({
    pairs: [{ from: 'EUR', to: 'USD' }],
    anchorDates: ['2026-11-10'],
    buildReport: async () => ({
      quote: { resolvedDate: '2026-11-10', rate: 0, resolutionKind: 'exact' },
      quoteMismatchCount: 0,
      mismatchCount: 0,
    }),
  })
  assert.equal(badRate.ok, false)
  assert.equal(badRate.failureCount, 1)
})

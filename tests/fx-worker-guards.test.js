const test = require('node:test')
const assert = require('node:assert/strict')

function makeRates(overrides = {}) {
  const rates = { eur: 1, usd: 1.1, gbp: 0.85, jpy: 165, cad: 1.5, aud: 1.65 }
  for (let i = 0; i < 105; i += 1) {
    const a = String.fromCharCode(97 + Math.floor(i / 26))
    const b = String.fromCharCode(97 + (i % 26))
    rates[`x${a}${b}`] = 10 + i
  }
  return { ...rates, ...overrides }
}

test('pages-upload: attaches AbortSignal.timeout and maps timeout errors to closed TIMEOUT reason', async () => {
  const { createPagesClient, PAGES_ERROR_REASONS, PAGES_OPERATIONS } = await import(
    '../worker/src/fx-publish/pages-upload.mjs'
  )
  const signals = []
  const sleeps = []
  const client = createPagesClient({
    accountId: 'acct-test',
    apiToken: 'tok-secret-never-leak',
    projectName: 'resplit-currency-api',
    requestTimeoutMs: 250,
    sleep: async (ms) => { sleeps.push(ms) },
    fetchImpl: async (_url, init) => {
      signals.push(init.signal)
      throw new DOMException('request timed out tok-secret-never-leak', 'TimeoutError')
    },
  })

  await assert.rejects(
    () => client.listDeployments(),
    (error) => {
      assert.equal(error.name, 'PagesApiError')
      assert.equal(error.operation, PAGES_OPERATIONS.LIST_DEPLOYMENTS)
      assert.equal(error.reason, PAGES_ERROR_REASONS.TIMEOUT)
      assert.ok(!error.message.includes('tok-secret-never-leak'))
      return true
    },
  )
  assert.equal(signals.length, 3)
  assert.ok(signals.every((sig) => sig instanceof AbortSignal))
  // Only sleeps between attempts (2 sleeps for 3 attempts, none after the final failure).
  assert.deepEqual(sleeps, [1000, 2000])
})

test('pages-upload: createDeployment is non-retryable on 5xx and timeout to prevent orphan deployments', async () => {
  const { createPagesClient, PAGES_ERROR_REASONS, PAGES_OPERATIONS } = await import(
    '../worker/src/fx-publish/pages-upload.mjs'
  )
  let calls = 0
  let sleeps = 0
  const client = createPagesClient({
    accountId: 'acct-test',
    apiToken: 'tok',
    projectName: 'resplit-currency-api',
    requestTimeoutMs: 250,
    sleep: async () => { sleeps += 1 },
    fetchImpl: async () => {
      calls += 1
      return new Response(JSON.stringify({ success: false, errors: [{ code: 10000 }] }), { status: 502 })
    },
  })

  await assert.rejects(
    () => client.createDeployment({ manifest: { '/index.json': 'abc' }, branch: 'main' }),
    (error) => {
      assert.equal(error.operation, PAGES_OPERATIONS.CREATE_DEPLOYMENT)
      assert.equal(error.reason, PAGES_ERROR_REASONS.HTTP_ERROR)
      assert.equal(error.status, 502)
      return true
    },
  )
  assert.equal(calls, 1)
  assert.equal(sleeps, 0)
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

test('reconcile: quarantines non-core anomaly on day 1 and escalates to error on consecutive day 2', async () => {
  const { fetchReconciledRates } = await import('../worker/src/fx-publish/reconcile.mjs')
  const priorRates = makeRates({ xaa: 10 })
  const anomalousRates = makeRates({ xaa: 35 }) // 3.5x jump on non-core code

  const makeFetch = () => async (url) => {
    if (String(url).includes('er-api')) {
      return {
        result: 'success',
        base_code: 'EUR',
        time_last_update_utc: 'Tue, 10 Nov 2026 00:00:01 +0000',
        rates: Object.fromEntries(Object.entries(anomalousRates).map(([k, v]) => [k.toUpperCase(), v])),
      }
    }
    return { base: 'EUR', date: '2026-11-10', rates: { USD: 1.1, GBP: 0.85, JPY: 165, CAD: 1.5, AUD: 1.65 } }
  }

  // Day 1: no prior streak -> carries forward prior rate with warn and records streak = 1.
  const day1Captures = []
  const day1 = await fetchReconciledRates({
    publishDate: '2026-11-10',
    archive: {
      listDates: () => ['2026-11-09'],
      loadRecord: (d) => d === '2026-11-09' ? { rates: priorRates, coverage: {} } : null,
    },
    fetchJson: makeFetch(),
    capture: async (ev) => { day1Captures.push(ev) },
  })
  assert.equal(day1.rates.xaa, 10)
  assert.equal(day1.reconciliation.quarantinedStreaks.xaa, 1)
  assert.equal(day1.reconciliation.quarantinedAnomalies[0].code, 'xaa')
  assert.ok(day1Captures.some((c) => c.signal === 'fx_rate_anomaly_quarantined' && c.level === 'warn'))

  // Day 2: prior coverage carries quarantinedStreaks: { xaa: 1 } -> escalates and throws!
  const day2Captures = []
  await assert.rejects(
    () => fetchReconciledRates({
      publishDate: '2026-11-10',
      archive: {
        listDates: () => ['2026-11-09'],
        loadRecord: (d) => d === '2026-11-09'
          ? { rates: priorRates, coverage: { quarantinedStreaks: { xaa: 1 } } }
          : null,
      },
      fetchJson: makeFetch(),
      capture: async (ev) => { day2Captures.push(ev) },
    }),
    (error) => {
      assert.equal(error.code, 'FX_QUARANTINE_ESCALATED')
      assert.match(error.message, /xaa \(day 2\)/)
      return true
    },
  )
  assert.ok(day2Captures.some((c) => c.signal === 'fx_rate_quarantine_escalated' && c.level === 'error'))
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
      if (String(url).endsWith('/archive-manifest.min.json')) {
        return Response.json({
          earliestDate: '2026-11-10',
          latestDate: null,
          availableDates: ['2026-11-10'],
          gapCount: 0,
          supportedCurrencies: ['eur', 'usd'],
        })
      }
      if (String(url).endsWith('/archive-years/2026.min.json')) {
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

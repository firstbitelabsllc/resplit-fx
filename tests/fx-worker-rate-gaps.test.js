const test = require('node:test')
const assert = require('node:assert/strict')

const {
  normalizeRates,
  parseErApiSnapshot,
  parseFrankfurterSnapshot,
} = require('../scripts/lib/sources.js')

function makeJsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
    },
  })
}

function withStubbedFetch(fetchImpl, run) {
  const originalFetch = global.fetch
  global.fetch = fetchImpl
  return Promise.resolve()
    .then(run)
    .finally(() => {
      global.fetch = originalFetch
    })
}

function createArchiveFetchStub(availableDates, rates) {
  const snapshotsByYear = new Map()
  for (const date of availableDates) {
    const year = date.slice(0, 4)
    if (!snapshotsByYear.has(year)) {
      snapshotsByYear.set(year, [])
    }
    snapshotsByYear.get(year).push({
      date,
      base: 'eur',
      rates,
    })
  }

  return async input => {
    const url = String(input)
    if (url.endsWith('/archive-manifest.json')) {
      return makeJsonResponse({
        earliestDate: availableDates[0] ?? null,
        latestDate: availableDates.at(-1) ?? null,
        availableDates,
        gapCount: 0,
        supportedCurrencies: Object.keys(rates).sort(),
      })
    }

    const match = url.match(/\/archive-years\/(\d{4})\.json$/)
    if (match) {
      return makeJsonResponse({
        year: match[1],
        base: 'eur',
        snapshots: snapshotsByYear.get(match[1]) ?? [],
      })
    }

    throw new Error(`Unexpected URL: ${url}`)
  }
}

function assertWithinRelativeTolerance(actual, expected, relativeTolerance = 1e-9, label = 'rate') {
  assert.equal(typeof actual, 'number', `${label} must be a number`)
  assert.ok(Number.isFinite(actual) && actual > 0, `${label} must be finite and positive, got ${actual}`)
  const relErr = Math.abs(actual - expected) / Math.abs(expected)
  assert.ok(
    relErr < relativeTolerance,
    `${label} expected ${expected} within relative ${relativeTolerance}, got ${actual} (relErr=${relErr})`
  )
}

// --- B6: stale /latest snapshot must not be reported as exact for today ---

test('worker quote route for today reports a stale latest snapshot as prior_day_fallback with its real resolvedDate', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-19T12:00:00Z') })
  const { handleRequest } = await import('../worker/src/index.mjs')

  await withStubbedFetch(async input => {
    const url = String(input)
    if (url.endsWith('/latest.json')) {
      return makeJsonResponse({
        date: '2026-11-18',
        base: 'eur',
        rates: { eur: 1, aed: 4, usd: 4 * 0.272295 },
      })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }, async () => {
    const response = await handleRequest(
      new Request('https://example.workers.dev/quote?from=AED&to=USD&date=2026-11-19', {
        headers: { 'x-request-id': 'req-stale-today' },
      }),
      { ASSET_BASE_URL: 'https://example-assets.dev' }
    )

    assert.equal(response.status, 200)
    const body = await response.json()
    assert.deepEqual(body, {
      from: 'AED',
      to: 'USD',
      requestedDate: '2026-11-19',
      resolvedDate: '2026-11-18',
      rate: 0.272295,
      resolutionKind: 'prior_day_fallback',
      warning: 'Using latest available rate (2026-11-18) for 2026-11-19.',
    })
  })
})

test('worker quote route for today reports a same-day latest snapshot as exact with no warning', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-19T12:00:00Z') })
  const { handleRequest } = await import('../worker/src/index.mjs')

  await withStubbedFetch(async input => {
    const url = String(input)
    if (url.endsWith('/latest.json')) {
      return makeJsonResponse({
        date: '2026-11-19',
        base: 'eur',
        rates: { eur: 1, aed: 4, usd: 4 * 0.272295 },
      })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }, async () => {
    const response = await handleRequest(
      new Request('https://example.workers.dev/quote?from=AED&to=USD&date=2026-11-19', {
        headers: { 'x-request-id': 'req-exact-today' },
      }),
      { ASSET_BASE_URL: 'https://example-assets.dev' }
    )

    assert.equal(response.status, 200)
    const body = await response.json()
    assert.deepEqual(body, {
      from: 'AED',
      to: 'USD',
      requestedDate: '2026-11-19',
      resolvedDate: '2026-11-19',
      rate: 0.272295,
      resolutionKind: 'exact',
      warning: null,
    })
  })
})

test('worker quote route falling back to latest for a missing prior date reports today_fallback with the real resolvedDate', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-19T12:00:00Z') })
  const { handleRequest } = await import('../worker/src/index.mjs')

  await withStubbedFetch(async input => {
    const url = String(input)
    if (url.endsWith('/archive-manifest.json')) {
      return new Response('unavailable', { status: 500 })
    }
    if (url.endsWith('/latest.json')) {
      return makeJsonResponse({
        date: '2026-11-18',
        base: 'eur',
        rates: { eur: 1, aed: 4, usd: 4 * 0.272295 },
      })
    }
    throw new Error(`Unexpected URL: ${url}`)
  }, async () => {
    const response = await handleRequest(
      new Request('https://example.workers.dev/quote?from=AED&to=USD&date=2026-11-10', {
        headers: { 'x-request-id': 'req-today-fallback' },
      }),
      { ASSET_BASE_URL: 'https://example-assets.dev' }
    )

    assert.equal(response.status, 200)
    const body = await response.json()
    assert.deepEqual(body, {
      from: 'AED',
      to: 'USD',
      requestedDate: '2026-11-10',
      resolvedDate: '2026-11-18',
      rate: 0.272295,
      resolutionKind: 'today_fallback',
      warning: 'Using today’s rate (2026-11-18) because 2026-11-10 is unavailable.',
    })
  })
})

const sameCurrencyRoutes = {
  quote: 'date=2026-11-19',
  history: 'start=2026-11-18&end=2026-11-19',
  coverage: 'anchorDate=2026-11-19&days=2',
}

for (const [route, dates] of Object.entries(sameCurrencyRoutes)) {
  test(`worker ${route} route rejects an unsupported same-currency pair`, async () => {
    const { handleRequest } = await import('../worker/src/index.mjs')

    await withStubbedFetch(createArchiveFetchStub(['2026-11-19'], { usd: 1.1, aed: 4 }), async () => {
      const response = await handleRequest(
        new Request(`https://example.workers.dev/${route}?from=ZZZ&to=ZZZ&${dates}`),
        { ASSET_BASE_URL: 'https://example-assets.dev' }
      )

      assert.equal(response.status, 400)
      const body = await response.json()
      assert.equal(body.error, 'INVALID_QUERY')
      assert.equal(body.message, 'Invalid currency code: ZZZ')
    })
  })
}

test('supported same-currency pairs keep their response shapes and USD needs no archive fetch', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-20T12:00:00Z') })
  const { handleRequest } = await import('../worker/src/index.mjs')
  const start = '2026-11-18'
  const end = '2026-11-19'

  for (const currency of ['USD', 'AED']) {
    const pair = { from: currency, to: currency }
    const quote = {
      ...pair,
      requestedDate: end,
      resolvedDate: end,
      rate: 1,
      resolutionKind: 'exact',
      warning: null,
    }
    const coverage = {
      requestedDays: 2,
      availableDays: 2,
      missingDayCount: 0,
      returnedRange: { start, end },
      archiveLatestDate: end,
      archiveGapCount: 0,
      absentDates: [],
    }
    const expected = {
      quote,
      history: { ...pair, start, end, points: [{ date: start, rate: 1 }, { date: end, rate: 1 }], coverage },
      coverage: {
        ...pair,
        checkedAt: '2026-11-20T12:00:00.000Z',
        anchorDate: end,
        requestedDays: 2,
        quote,
        historyCoverage: coverage,
        freshness: { quoteResolvedLagDays: 0, archiveLatestLagDays: 0, staleAgainstAnchor: false },
        mismatchCount: 0,
        quoteMismatchCount: 0,
        signals: [],
      },
    }
    const fetchImpl = currency === 'USD'
      ? t.mock.fn(async () => { throw new Error('Archive unavailable') })
      : createArchiveFetchStub([end], { usd: 1.1, aed: 4 })
    await withStubbedFetch(fetchImpl, async () => {
      for (const [route, dates] of Object.entries(sameCurrencyRoutes)) {
        const response = await handleRequest(
          new Request(`https://example.workers.dev/${route}?from=${currency}&to=${currency}&${dates}`),
          { ASSET_BASE_URL: 'https://example-assets.dev' }
        )
        assert.equal(response.status, 200, `${currency} ${route}`)
        assert.deepEqual(await response.json(), expected[route])
      }
    })
    if (currency === 'USD') assert.equal(fetchImpl.mock.callCount(), 0)
  }
})

test('a supported same-currency pair still answers 1 when the archive manifest cannot be read', async () => {
  const { handleRequest } = await import('../worker/src/index.mjs')
  const failures = {
    'the fetch throws': async () => {
      throw new Error('Archive unavailable')
    },
    'the manifest has no currency list': async () => new Response(JSON.stringify({}), { status: 200 }),
    'the manifest lists no currencies': async () =>
      new Response(JSON.stringify({ supportedCurrencies: [] }), { status: 200 }),
  }

  for (const [name, fetchImpl] of Object.entries(failures)) {
    await withStubbedFetch(fetchImpl, async () => {
      for (const route of ['quote', 'history']) {
        const response = await handleRequest(
          new Request(`https://example.workers.dev/${route}?from=EUR&to=EUR&${sameCurrencyRoutes[route]}`),
          { ASSET_BASE_URL: 'https://example-assets.dev' }
        )
        assert.equal(response.status, 200, `${route} when ${name}`)
        const body = await response.json()
        assert.equal(route === 'quote' ? body.rate : body.points[0].rate, 1, `${route} when ${name}`)
      }
    })
  }
})

// --- B8: normalizeRates and provider parsers must drop zero, negative, NaN, and non-numeric rates ---

test('provider and package rate normalizers accept only positive finite numbers and whole numeric strings', async () => {
  const { canonicalizeRates } = await import('../worker/src/fx-store.mjs')
  const rates = {
    USD: '1.23',
    AED: 1.23,
    JPY: '  1e-5  ',
    SUFFIX: '1.23abc',
    STR: 'abc',
    EMPTY: '',
    WHITESPACE: '   ',
    NULL: null,
    UNDEF: undefined,
    TRUE: true,
    ARRAY: [],
    NUMERIC_ARRAY: [1.23],
    OBJECT: {},
    ZERO: '0',
    NEG: '-1',
    INF: 'Infinity',
    HEX: '0x10',
    BINARY: '0b11',
  }
  const expected = { aed: 1.23, jpy: 1e-5, usd: 1.23 }

  assert.deepEqual(normalizeRates(rates), expected, 'normalizeRates')
  assert.deepEqual(canonicalizeRates(normalizeRates(rates)), expected, 'canonicalizeRates')
})

test('normalizeRates drops zero, negative, NaN, infinite, and non-numeric provider rates', () => {
  const normalized = normalizeRates({
    EUR: 1,
    USD: 1.1,
    JPY: 165.25,
    ZERO: 0,
    NEG: -1.5,
    NAN: Number.NaN,
    INF: Number.POSITIVE_INFINITY,
    NINF: Number.NEGATIVE_INFINITY,
    STR: 'not-a-number',
    EMPTY: '',
    NULL: null,
    UNDEF: undefined,
  })

  assert.deepEqual(normalized, {
    eur: 1,
    jpy: 165.25,
    usd: 1.1,
  })
  assert.deepEqual(Object.keys(normalized), ['eur', 'jpy', 'usd'])
})

test('parseErApiSnapshot strips non-positive and non-numeric rates and refuses under-covered snapshots', () => {
  const snapshot = parseErApiSnapshot(
    {
      result: 'success',
      base_code: 'EUR',
      time_last_update_utc: 'Thu, 19 Nov 2026 00:00:01 +0000',
      rates: {
        EUR: 1,
        USD: 1.1,
        ZERO: 0,
        NEG: -2.5,
        NAN: Number.NaN,
        STR: 'oops',
      },
    },
    { minCurrencies: 2 }
  )

  assert.equal(snapshot.source, 'er-api')
  assert.equal(snapshot.date, '2026-11-19')
  assert.deepEqual(snapshot.rates, { eur: 1, usd: 1.1 })

  assert.throws(
    () =>
      parseErApiSnapshot(
        {
          result: 'success',
          base_code: 'EUR',
          time_last_update_utc: 'Thu, 19 Nov 2026 00:00:01 +0000',
          rates: {
            EUR: 1,
            ZERO: 0,
            NEG: -2.5,
            NAN: Number.NaN,
            STR: 'oops',
          },
        },
        { minCurrencies: 2 }
      ),
    /expected at least 2 currencies, got 1/
  )
})

test('parseFrankfurterSnapshot refuses non-positive, non-numeric, and per-provider rates', () => {
  const valid = parseFrankfurterSnapshot(
    [
      { date: '2026-11-19', base: 'EUR', quote: 'USD', rate: 1.1 },
    ],
    { minCurrencies: 2, requiredCurrencies: ['eur', 'usd'] }
  )

  assert.equal(valid.source, 'frankfurter-v2')
  assert.equal(valid.date, '2026-11-19')
  assert.deepEqual(valid.rates, { eur: 1, usd: 1.1 })

  for (const badRate of [0, -0.5, Number.NaN, 'N/A']) {
    assert.throws(
      () => parseFrankfurterSnapshot(
        [
          { date: '2026-11-19', base: 'EUR', quote: 'USD', rate: 1.1 },
          { date: '2026-11-19', base: 'EUR', quote: 'JPY', rate: badRate },
        ],
        { minCurrencies: 2, requiredCurrencies: ['eur', 'usd'] }
      ),
      /non-positive rate/
    )
  }
})

// --- B12: computeCrossRate must keep precision for very small cross rates ---

const SMALL_CROSS_RATE_SNAPSHOT = {
  eur: 1,
  usd: 1.1,
  idr: 17600,
  vnd: 27500,
  jpy: 165,
}

const SMALL_CROSS_RATE_CASES = [
  // Hand-computed from EUR-based rates: toRate / fromRate
  { from: 'IDR', to: 'USD', expected: 0.0000625 },          // 1.1 / 17600 = 1 / 16000
  { from: 'VND', to: 'USD', expected: 0.00004 },            // 1.1 / 27500 = 1 / 25000
  { from: 'JPY', to: 'USD', expected: 1.1 / 165 },          // 1 / 150 = 0.006666666666666667
]

test('worker quote route preserves precision for small non-EUR cross rates (IDR, VND, JPY to USD)', async () => {
  const { handleRequest } = await import('../worker/src/index.mjs')
  const archiveFetch = createArchiveFetchStub(['2026-02-23'], SMALL_CROSS_RATE_SNAPSHOT)

  await withStubbedFetch(archiveFetch, async () => {
    for (const { from, to, expected } of SMALL_CROSS_RATE_CASES) {
      const response = await handleRequest(
        new Request(`https://example.workers.dev/quote?from=${from}&to=${to}&date=2026-02-23`, {
          headers: { 'x-request-id': `req-small-quote-${from.toLowerCase()}` },
        }),
        { ASSET_BASE_URL: 'https://example-assets.dev' }
      )

      assert.equal(response.status, 200)
      const body = await response.json()
      assert.equal(body.from, from)
      assert.equal(body.to, to)
      assert.equal(body.requestedDate, '2026-02-23')
      assert.equal(body.resolvedDate, '2026-02-23')
      assert.equal(body.resolutionKind, 'exact')
      assertWithinRelativeTolerance(body.rate, expected, 1e-9, `${from}->${to} quote rate`)
    }
  })
})

test('worker history route preserves precision for small non-EUR cross rates (IDR, VND, JPY to USD)', async () => {
  const { handleRequest } = await import('../worker/src/index.mjs')
  const archiveFetch = createArchiveFetchStub(['2026-02-23'], SMALL_CROSS_RATE_SNAPSHOT)

  await withStubbedFetch(archiveFetch, async () => {
    for (const { from, to, expected } of SMALL_CROSS_RATE_CASES) {
      const response = await handleRequest(
        new Request(`https://example.workers.dev/history?from=${from}&to=${to}&start=2026-02-23&end=2026-02-23`, {
          headers: { 'x-request-id': `req-small-history-${from.toLowerCase()}` },
        }),
        { ASSET_BASE_URL: 'https://example-assets.dev' }
      )

      assert.equal(response.status, 200)
      const body = await response.json()
      assert.equal(body.points.length, 1, `${from}->${to} history must return 1 point`)
      assert.equal(body.coverage.absentDates.length, 0, `${from}->${to} must not be treated as absent`)
      assert.equal(body.points[0].date, '2026-02-23')
      assertWithinRelativeTolerance(body.points[0].rate, expected, 1e-9, `${from}->${to} history rate`)
    }
  })
})

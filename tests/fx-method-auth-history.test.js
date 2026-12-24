const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const yaml = require('yaml')

function createCompactMemoryStore(availableDates, rates = { eur: 1, usd: 1.2, aed: 4 }) {
  const uniqueDates = [...new Set(availableDates)]
  const snapshotsByYear = new Map()
  for (const date of uniqueDates) {
    const year = date.slice(0, 4)
    if (!snapshotsByYear.has(year)) snapshotsByYear.set(year, [])
    snapshotsByYear.get(year).push({ date, base: 'eur', rates })
  }
  const latestDate = [...uniqueDates].sort().at(-1) ?? null
  return {
    kind: 'memory',
    format: 'compact',
    async readManifest() {
      return {
        manifest: {
          earliestDate: [...uniqueDates].sort()[0] ?? null,
          latestDate,
          availableDates,
          gapCount: 0,
          supportedCurrencies: Object.keys(rates).sort(),
        },
        etag: 'etag-1',
      }
    },
    async readLatest() {
      return latestDate ? { date: latestDate, base: 'eur', rates } : null
    },
    async readYear(year) {
      return { year, base: 'eur', snapshots: snapshotsByYear.get(year) ?? [] }
    },
  }
}

function createFetchStubForDates(availableDates, rates = { eur: 1, usd: 1.2, aed: 4 }) {
  const store = createCompactMemoryStore(availableDates, rates)
  return async (input) => {
    const url = String(input)
    if (url.endsWith('/archive-manifest.json')) {
      const { manifest } = await store.readManifest()
      return new Response(JSON.stringify(manifest), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    const match = url.match(/\/archive-years\/(\d{4})\.json$/)
    if (match) {
      const yearPayload = await store.readYear(match[1])
      return new Response(JSON.stringify(yearPayload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    throw new Error(`Unexpected fetch URL: ${url}`)
  }
}

test('worker read routes reject non-GET/HEAD methods with 405 and Allow header', async () => {
  const { handleRequest } = await import('../worker/src/index.mjs')

  for (const route of [
    '/quote?from=AED&to=USD&date=2026-02-23',
    '/history?from=AED&to=USD&start=2026-02-21&end=2026-02-23',
    '/coverage?from=AED&to=USD&anchorDate=2026-02-23&days=3',
  ]) {
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const response = await handleRequest(
        new Request(`https://example.workers.dev${route}`, {
          method,
          headers: { 'x-request-id': `req-${method}` },
        }),
        { ASSET_BASE_URL: 'https://example-assets.dev' }
      )
      assert.equal(response.status, 405, `${method} ${route} should return 405`)
      assert.equal(response.headers.get('allow'), 'GET, HEAD')
      assert.equal(response.headers.get('cache-control'), 'no-store')
      assert.equal(response.headers.get('x-request-id'), `req-${method}`)
      const body = await response.json()
      assert.equal(body.error, 'METHOD_NOT_ALLOWED')
    }
  }
})

test('worker read routes support HEAD with empty body and matching status/headers', async () => {
  const { handleRequest } = await import('../worker/src/index.mjs')
  const originalFetch = global.fetch
  global.fetch = createFetchStubForDates(['2026-02-21', '2026-02-22', '2026-02-23'])
  try {
    for (const [route, expectedCache] of [
      ['/quote?from=AED&to=USD&date=2026-02-23', 'public, s-maxage=3600, stale-while-revalidate=86400'],
      ['/history?from=AED&to=USD&start=2026-02-21&end=2026-02-23', 'public, s-maxage=3600, stale-while-revalidate=86400'],
      ['/coverage?from=AED&to=USD&anchorDate=2026-02-23&days=3', 'no-store'],
    ]) {
      const response = await handleRequest(
        new Request(`https://example.workers.dev${route}`, {
          method: 'HEAD',
          headers: { 'x-request-id': 'req-head-check' },
        }),
        { ASSET_BASE_URL: 'https://example-assets.dev' }
      )
      assert.equal(response.status, 200, `HEAD ${route} should return 200`)
      assert.equal(response.headers.get('cache-control'), expectedCache)
      assert.equal(response.headers.get('x-request-id'), 'req-head-check')
      assert.equal(await response.text(), '')
    }

    const badHead = await handleRequest(
      new Request('https://example.workers.dev/quote?from=AED', { method: 'HEAD' }),
      { ASSET_BASE_URL: 'https://example-assets.dev' }
    )
    assert.equal(badHead.status, 400)
    assert.equal(await badHead.text(), '')
  } finally {
    global.fetch = originalFetch
  }
})

test('worker /cron/fx-canary rejects disallowed HTTP methods with 405 and Allow: GET, POST', async () => {
  const { handleRequest } = await import('../worker/src/index.mjs')
  for (const method of ['PUT', 'DELETE', 'PATCH', 'HEAD']) {
    const response = await handleRequest(
      new Request('https://example.workers.dev/cron/fx-canary', {
        method,
        headers: { authorization: 'Bearer top-secret' },
      }),
      { CRON_SECRET: 'top-secret' }
    )
    assert.equal(response.status, 405, `${method} /cron/fx-canary should return 405`)
    assert.equal(response.headers.get('allow'), 'GET, POST')
    assert.equal(response.headers.get('cache-control'), 'no-store')
  }
})

test('isAuthorizedCronRequest uses constant-time comparison and rejects whitespace-only secrets', async () => {
  const { isAuthorizedCronRequest } = await import('../worker/src/fx-canary.mjs')
  const reqWith = (authorization) =>
    new Request('https://example.workers.dev/cron/fx-canary', {
      headers: authorization === undefined ? {} : { authorization },
    })

  assert.equal(isAuthorizedCronRequest(reqWith('Bearer exact-secret-123'), { CRON_SECRET: 'exact-secret-123' }), true)
  assert.equal(isAuthorizedCronRequest(reqWith('Bearer exact-secret-124'), { CRON_SECRET: 'exact-secret-123' }), false)
  assert.equal(isAuthorizedCronRequest(reqWith('Bearer exact-secret-12'), { CRON_SECRET: 'exact-secret-123' }), false)
  assert.equal(isAuthorizedCronRequest(reqWith('Bearer exact-secret-1234'), { CRON_SECRET: 'exact-secret-123' }), false)
  assert.equal(isAuthorizedCronRequest(reqWith('bearer exact-secret-123'), { CRON_SECRET: 'exact-secret-123' }), false)
  assert.equal(isAuthorizedCronRequest(reqWith('Bearer    '), { CRON_SECRET: '   ' }), false)
  assert.equal(isAuthorizedCronRequest(reqWith('Bearer '), { CRON_SECRET: '' }), false)
  assert.equal(isAuthorizedCronRequest(reqWith(undefined), { CRON_SECRET: 'exact-secret-123' }), false)

  const src = fs.readFileSync(path.join(__dirname, '..', 'worker', 'src', 'fx-canary.mjs'), 'utf8')
  assert.equal(src.includes('authorization === `Bearer ${secret}`'), false)
})

test('buildFxHistoryResponse deduplicates and sorts unsorted manifest availableDates', async () => {
  const { buildFxHistoryResponse } = await import('../worker/src/fx-contract.mjs')
  const store = createCompactMemoryStore([
    '2026-02-23',
    '2026-02-21',
    '2026-02-23',
    '2026-02-22',
    '2026-02-21',
  ])

  const history = await buildFxHistoryResponse({
    from: 'AED',
    to: 'USD',
    start: '2026-02-21',
    end: '2026-02-23',
    store,
  })

  assert.deepEqual(
    history.points.map((point) => point.date),
    ['2026-02-21', '2026-02-22', '2026-02-23']
  )
  assert.equal(history.coverage.availableDays, 3)
  assert.equal(history.coverage.missingDayCount, 0)
  assert.deepEqual(history.coverage.returnedRange, {
    start: '2026-02-21',
    end: '2026-02-23',
  })
})

test('openapi.yaml matches runtime 366-day max and documents 405 MethodNotAllowed on public routes', () => {
  const spec = yaml.parse(
    fs.readFileSync(path.join(__dirname, '..', 'openapi', 'openapi.yaml'), 'utf8')
  )
  const daysParam = spec.paths['/coverage'].get.parameters.find((p) => p.name === 'days')
  assert.equal(daysParam.schema.maximum, 366)
  assert.ok(spec.components.responses.MethodNotAllowed)
  for (const route of ['/health', '/quote', '/history', '/coverage']) {
    assert.ok(spec.paths[route].get.responses['405'], `${route} missing 405 response in OpenAPI`)
  }
})

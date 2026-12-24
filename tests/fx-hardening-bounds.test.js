const test = require('node:test')
const assert = require('node:assert/strict')
const { computeExactCrossRate, computeExactCrossRates } = require('../scripts/lib/cross-rate.js')

test('cross-rate: rejects overflow, underflow, and prototype property lookups', () => {
  assert.equal(computeExactCrossRate({ eur: 1, sub: 1e-320 }, 'sub', 'eur'), null)
  assert.equal(computeExactCrossRate({ eur: 1, tiny: 1e-308, huge: 1e308 }, 'tiny', 'huge'), null)
  assert.equal(computeExactCrossRate({ eur: 1, tiny: 1e-308, huge: 1e308 }, 'huge', 'tiny'), null)

  const proto = { usd: 1.25 }
  const rates = Object.create(proto)
  rates.eur = 1
  rates.gbp = 0.85
  assert.equal(computeExactCrossRate(rates, 'eur', 'usd'), null)
  assert.equal(computeExactCrossRate(rates, 'usd', 'eur'), null)
  assert.equal(computeExactCrossRate(rates, 'gbp', 'usd'), null)
  assert.equal(computeExactCrossRate(rates, 'eur', 'gbp'), 0.85)

  const derived = computeExactCrossRates(1e-308, { eur: 1, huge: 1e308, tiny: 1e-308 }, 'tiny')
  assert.equal(derived.tiny, 1)
  assert.equal(Object.hasOwn(derived, 'huge'), false)
  assert.equal(Object.hasOwn(derived, 'eur'), true)
})

test('fx-store: snapshotKey rejects traversal and malformed dates, fetchTextBounded rejects huge Content-Length, and year cache uses LRU', async () => {
  const {
    createCachedArchiveStore,
    fetchTextBounded,
    snapshotKey,
  } = await import('../worker/src/fx-store.mjs')

  assert.equal(snapshotKey('2026-12-21'), 'snapshots/2026-12-21.json')
  for (const badDate of ['../../archive-manifest', '2026-12-21?x=1', '2026-02-30', '', null]) {
    assert.throws(() => snapshotKey(badDate), /Invalid snapshot date/)
  }

  let bodyReadAttempted = false
  await assert.rejects(
    () => fetchTextBounded(
      'https://assets.example/archive-manifest.json',
      async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': '9'.repeat(400) }),
        async text() {
          bodyReadAttempted = true
          return '{}'
        },
      }),
      { maxBytes: 1024 }
    ),
    /Fetch payload too large/
  )
  assert.equal(bodyReadAttempted, false)

  const readLog = []
  const inner = {
    kind: 'memory',
    format: 'compact',
    async readManifest() { return null },
    async readLatest() { return null },
    async readLatestForCurrency() { return null },
    async readSnapshot() { return null },
    async readYear(year) {
      readLog.push(year)
      return { year, base: 'eur', snapshots: [] }
    },
  }
  const cached = createCachedArchiveStore(inner, { maxCachedYears: 2 })
  await cached.readYear('2024', { cacheTag: 'v1' })
  await cached.readYear('2025', { cacheTag: 'v1' })
  // Refresh 2024 so 2025 becomes the least recently used entry.
  await cached.readYear('2024', { cacheTag: 'v1' })
  await cached.readYear('2026', { cacheTag: 'v1' })
  await cached.readYear('2024', { cacheTag: 'v1' })
  assert.deepEqual(readLog, ['2024', '2025', '2026'])
})

test('reconcile: createFetchJson enforces streaming byte cap and labels body-read timeouts as FETCH_TIMEOUT', async () => {
  const { createFetchJson } = await import('../worker/src/fx-publish/reconcile.mjs')

  let canceledReason = null
  const oversizedFetch = createFetchJson(async () => {
    let chunksLeft = 5
    const body = new ReadableStream({
      pull(controller) {
        if (chunksLeft <= 0) {
          controller.close()
          return
        }
        chunksLeft -= 1
        controller.enqueue(new Uint8Array(64).fill(65))
      },
      cancel(reason) {
        canceledReason = reason
      },
    })
    return new Response(body, { status: 200 })
  }, { maxBytes: 100 })

  await assert.rejects(
    () => oversizedFetch('https://example.invalid/huge'),
    /Fetch payload too large/
  )
  assert.equal(canceledReason, 'fx_payload_too_large')

  const bodyTimeoutFetch = createFetchJson(async () => {
    const body = new ReadableStream({
      pull() {
        return Promise.reject(new DOMException('body timed out', 'TimeoutError'))
      },
    })
    return new Response(body, { status: 200 })
  }, { defaultTimeoutMs: 777 })

  await assert.rejects(
    () => bodyTimeoutFetch('https://example.invalid/slow-body'),
    (error) => error.code === 'FETCH_TIMEOUT' && /timed out after 777ms/.test(error.message)
  )
})

test('fx-publish handler: rejects whitespace-only PUBLISH_TRIGGER_SECRET', async () => {
  const { createHandler } = await import('../worker/src/fx-publish/handler.mjs')
  let storeCalled = false
  const handler = createHandler({
    createStore() {
      storeCalled = true
      throw new Error('store should not be invoked for blank secret')
    },
  })

  const response = await handler.fetch(
    new Request('https://publish.example/run', {
      method: 'POST',
      headers: { authorization: 'Bearer    ' },
    }),
    { PUBLISH_TRIGGER_SECRET: '   ' }
  )
  assert.equal(response.status, 404)
  assert.equal(storeCalled, false)
})

test('fx-contract, date-utils, and request-id validate non-string and non-integer inputs cleanly', async () => {
  const { normalizeCurrencyCode } = await import('../worker/src/fx-contract.mjs')
  const { dateDaysBefore } = await import('../worker/src/date-utils.mjs')
  const { isValidCorrelationId } = await import('../worker/src/request-id.mjs')

  for (const badCode of [null, undefined, 123, {}]) {
    assert.throws(() => normalizeCurrencyCode(badCode), /Invalid currency code/)
  }
  assert.equal(normalizeCurrencyCode(' usd '), 'USD')

  for (const badDays of [NaN, Infinity, -Infinity, 1.5, '1', null]) {
    assert.throws(() => dateDaysBefore('2026-12-21', badDays), /Invalid days/)
  }
  assert.equal(dateDaysBefore('2026-12-21', 1), '2026-12-20')

  for (const badId of [null, undefined, 42, {}, []]) {
    assert.equal(isValidCorrelationId(badId), false)
  }
  assert.equal(isValidCorrelationId('req-ok_1.2:3'), true)
})

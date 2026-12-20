const test = require('node:test')
const assert = require('node:assert/strict')

test('fx-contract rejects chunked upstream JSON exceeding MAX_FX_JSON_BYTES without Content-Length', async () => {
  const { buildFxQuoteResponse, MAX_FX_JSON_BYTES } = await import('../worker/src/fx-contract.mjs')

  let cancelled = false
  let emittedChunks = 0
  const chunk = new Uint8Array(1024 * 1024)
  chunk.fill(0x20)
  const oversizeStream = new ReadableStream({
    pull(controller) {
      emittedChunks += 1
      controller.enqueue(chunk)
      if (emittedChunks >= 15) {
        controller.close()
      }
    },
    cancel() {
      cancelled = true
    },
  })

  await assert.rejects(
    () =>
      buildFxQuoteResponse({
        from: 'EUR',
        to: 'USD',
        date: '2026-10-26',
        baseUrl: 'https://assets.example',
        fetchImpl: async (url) => {
          if (String(url).includes('archive-manifest')) {
            return new Response(oversizeStream, {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          }
          return new Response('not found', { status: 404 })
        },
      }),
    new RegExp(`Fetch payload too large: \\d+ bytes > ${MAX_FX_JSON_BYTES}`),
  )
  assert.equal(cancelled, true)
})

test('fx-contract handles concurrent stale-date fallback and extreme cross-rate rounding deterministically', async () => {
  const { buildFxQuoteResponse } = await import('../worker/src/fx-contract.mjs')

  const manifest = {
    generatedAt: '2026-12-18T00:00:00.000Z',
    base: 'eur',
    earliestDate: '2026-10-01',
    latestDate: '2026-12-16',
    availableDates: ['2026-12-15', '2026-12-16'],
    gapCount: 0,
    supportedCurrencies: ['eur', 'usd', 'jpy', 'kwd', 'idr'],
  }
  const year2026 = {
    year: '2026',
    base: 'eur',
    snapshots: [
      {
        date: '2026-12-15',
        base: 'eur',
        rates: { eur: 1, usd: 1.05, jpy: 162.5, kwd: 0.323, idr: 17000 },
      },
      {
        date: '2026-12-16',
        base: 'eur',
        rates: { eur: 1, usd: 1.08, jpy: 165.0, kwd: 0.333, idr: 17500 },
      },
    ],
  }

  const fetchImpl = async (url) => {
    const s = String(url)
    if (s.endsWith('/archive-manifest.min.json')) {
      return Response.json(manifest)
    }
    if (s.endsWith('/archive-years/2026.min.json')) {
      return Response.json(year2026)
    }
    return new Response('not found', { status: 404 })
  }

  // Fire 20 concurrent quotes across stale date + extreme pairs (KWD->IDR, IDR->KWD, JPY->KWD).
  const pairs = [
    ['KWD', 'IDR'],
    ['IDR', 'KWD'],
    ['JPY', 'KWD'],
    ['USD', 'JPY'],
  ]
  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) => {
      const [from, to] = pairs[i % pairs.length]
      return buildFxQuoteResponse({
        from,
        to,
        date: '2026-12-18',
        baseUrl: 'https://assets.example',
        fetchImpl,
      })
    }),
  )

  for (const q of results) {
    assert.equal(q.resolvedDate, '2026-12-16')
    assert.equal(q.resolutionKind, 'prior_day_fallback')
    assert.ok(Number.isFinite(q.rate) && q.rate > 0)
    assert.ok(typeof q.warning === 'string' && q.warning.includes('2026-12-16'))
  }
  // Reciprocal consistency within float tolerance.
  const kwdToIdr = results[0].rate
  const idrToKwd = results[1].rate
  assert.ok(Math.abs(kwdToIdr * idrToKwd - 1) < 1e-12)
})

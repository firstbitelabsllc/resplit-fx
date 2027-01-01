const test = require('node:test')
const assert = require('node:assert/strict')

test('request-id: attachRequestCorrelationHeaders handles immutable Response.redirect without throwing', async () => {
  const { attachRequestCorrelationHeaders } = await import('../worker/src/request-id.mjs')

  const redirect = Response.redirect('https://resplit.app/rates', 302)
  const correlated = attachRequestCorrelationHeaders(redirect, 'trace-immutable-123')

  assert.equal(correlated.status, 302)
  assert.equal(correlated.headers.get('location'), 'https://resplit.app/rates')
  assert.equal(correlated.headers.get('x-request-id'), 'trace-immutable-123')
  assert.equal(correlated.headers.get('x-resplit-trace-id'), 'trace-immutable-123')
  assert.equal(
    correlated.headers.get('access-control-expose-headers'),
    'x-request-id, x-resplit-trace-id, cf-ray'
  )
})

test('request-id: attachRequestCorrelationHeaders merges existing Access-Control-Expose-Headers without clobbering', async () => {
  const { attachRequestCorrelationHeaders } = await import('../worker/src/request-id.mjs')

  const response = new Response('ok', {
    status: 200,
    headers: {
      'Access-Control-Expose-Headers': 'ETag, X-Custom-Header, x-request-id',
    },
  })
  const correlated = attachRequestCorrelationHeaders(response, 'trace-merge-456')

  assert.equal(correlated, response)
  assert.equal(
    correlated.headers.get('access-control-expose-headers'),
    'ETag, X-Custom-Header, x-request-id, x-resplit-trace-id, cf-ray'
  )
})

test('request-observability: observeRequest handles immutable responses, preserves fallback_leg, and sanitizes invalid client IDs', async () => {
  const { observeRequest, withFallbackLeg } = await import('../worker/src/request-observability.mjs')

  const logs = []
  const origLog = console.log
  console.log = (line) => logs.push(line)
  try {
    const req = new Request('https://fx.resplit.app/quote?from=USD&to=EUR', {
      headers: {
        'x-request-id': 'bad id with spaces',
      },
    })
    const res = await observeRequest(req, async (correlatedReq) => {
      const forwardedId = correlatedReq.headers.get('x-request-id')
      assert.ok(forwardedId && !forwardedId.includes(' '))
      assert.equal(correlatedReq.headers.get('x-resplit-trace-id'), forwardedId)
      return withFallbackLeg(Response.redirect('https://fx.resplit.app/v2/quote', 302), 'cache')
    })

    assert.equal(res.status, 302)
    assert.ok(res.headers.get('x-request-id'))
    assert.equal(res.headers.get('x-resplit-trace-id'), res.headers.get('x-request-id'))
    assert.equal(logs.length, 1)

    const record = JSON.parse(logs[0])
    assert.equal(record.signal, 'request_completed')
    assert.equal(record.route, '/quote')
    assert.equal(record.status, 302)
    assert.equal(record.fallback_leg, 'cache')
    assert.equal(record.trace_id, res.headers.get('x-request-id'))
  } finally {
    console.log = origLog
  }
})

test('request-observability: unknown route, unknown fallback_leg, dispatch error, and non-object withFallbackLeg are handled safely', async () => {
  const { observeRequest, withFallbackLeg } = await import('../worker/src/request-observability.mjs')

  assert.equal(withFallbackLeg(null, 'cache'), null)
  assert.equal(withFallbackLeg(undefined, 'exact'), undefined)

  const logs = []
  const origLog = console.log
  console.log = (line) => logs.push(line)
  try {
    const req = new Request('https://fx.resplit.app/not-a-real-route', {
      headers: { 'x-resplit-trace-id': 'valid-trace-789' },
    })
    const res = await observeRequest(req, async () => {
      return withFallbackLeg(new Response('ok', { status: 200 }), 'unlisted_leg')
    })
    assert.equal(res.status, 200)
    const okRecord = JSON.parse(logs[0])
    assert.equal(okRecord.route, 'unknown')
    assert.equal(okRecord.fallback_leg, 'none')
    assert.equal(okRecord.trace_id, 'valid-trace-789')

    await assert.rejects(
      () => observeRequest(new Request('https://fx.resplit.app/health'), async () => {
        throw new Error('downstream boom')
      }),
      /downstream boom/
    )
    const errRecord = JSON.parse(logs[1])
    assert.equal(errRecord.route, '/health')
    assert.equal(errRecord.status, 500)
    assert.equal(errRecord.fallback_leg, 'none')
  } finally {
    console.log = origLog
  }
})

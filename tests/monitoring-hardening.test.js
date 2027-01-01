const test = require('node:test')
const assert = require('node:assert/strict')

test('monitoring: tracePropagationTargets only matches resplit.app hosts and blocks path/query spoofing', async () => {
  const { getSentryWorkerOptions } = await import('../worker/src/monitoring.mjs')
  const opts = getSentryWorkerOptions({ SENTRY_DSN: 'https://key@o1.ingest.sentry.io/1' })
  assert.ok(opts && Array.isArray(opts.tracePropagationTargets))
  const [pattern] = opts.tracePropagationTargets

  // Must match resplit-owned origins (case-insensitive, bare or subdomain, optional port).
  assert.equal(pattern.test('https://resplit.app/quote'), true)
  assert.equal(pattern.test('https://fx.resplit.app/quote?from=USD'), true)
  assert.equal(pattern.test('https://API.RESPLIT.APP:8443/health'), true)
  assert.equal(pattern.test('https://resplit.app'), true)

  // Must NOT match third-party hosts embedding //resplit.app in path, query, or lookalike host.
  assert.equal(pattern.test('https://evil.com/proxy//resplit.app/rates'), false)
  assert.equal(pattern.test('https://evil.com/?next=https://resplit.app/'), false)
  assert.equal(pattern.test('https://resplit.app.evil.com/quote'), false)
  assert.equal(pattern.test('https://notresplit.app/quote'), false)
  assert.equal(pattern.test('https://resplit.app@evil.com/quote'), false)
})

test('monitoring: scrubSentryEvent scrubs event.transaction and multi-@ URL userinfo credentials', async () => {
  const { applySentryCorrelationRequestFilter } = await import('../worker/src/monitoring.mjs')

  const secret = 'my_runtime_secret_value_123'
  const scrubbed = applySentryCorrelationRequestFilter(
    {
      transaction: `GET https://user:topsecret@api.cloudflare.com/accounts/acct99999999/kv?token=${secret}`,
      request: {
        url: 'https://user@domain:p@ssword@api.example.com/v1/rates?api_key=abc',
        headers: {},
      },
    },
    { API_SECRET: secret }
  )

  assert.equal(scrubbed.transaction.includes('topsecret'), false)
  assert.equal(scrubbed.transaction.includes('acct99999999'), false)
  assert.equal(scrubbed.transaction.includes(secret), false)
  assert.equal(scrubbed.transaction.includes('?token='), false)

  assert.equal(scrubbed.request.url, 'https://api.example.com/v1/rates')
  assert.equal(scrubbed.request.url.includes('p@ssword'), false)
  assert.equal(scrubbed.request.url.includes('domain'), false)
})

test('monitoring: getSentryWorkerOptions handles undefined env, blank DSN, and blank SENTRY_TRACES_RATE safely', async () => {
  const { getSentryWorkerOptions } = await import('../worker/src/monitoring.mjs')

  assert.equal(getSentryWorkerOptions(undefined), undefined)
  assert.equal(getSentryWorkerOptions(null), undefined)
  assert.equal(getSentryWorkerOptions({ SENTRY_DSN: '   \t\n ' }), undefined)

  const opts = getSentryWorkerOptions({
    SENTRY_DSN: 'https://key@o1.ingest.sentry.io/1',
    SENTRY_TRACES_RATE: '   ',
  })
  assert.ok(opts)
  assert.equal(opts.tracesSampleRate, 0.05)
})

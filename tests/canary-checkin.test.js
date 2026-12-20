const test = require('node:test')
const assert = require('node:assert/strict')

const CHECK_IN_ID = '0123456789abcdef0123456789abcdef'
const OTHER_CHECK_IN_ID = 'fedcba9876543210fedcba9876543210'
const ENV = { SENTRY_DSN: 'fake' }
const URL = 'https://sentry.example/envelope'

async function checkInWorld(t, deliveries = [], { flushResult = true, realTimers = false } = {}) {
  const monitoring = await import('../worker/src/monitoring.mjs')
  const captures = [], logs = [], flushes = []
  monitoring.setSentryWorkerSdkForTests({
    captureCheckIn(payload) {
      captures.push(payload)
      const delivery = deliveries[captures.length - 1]
      if (delivery !== undefined) {
        monitoring.setCheckInDeliveryForTests(payload.checkInId, delivery)
      }
    },
    async flush(timeout) {
      flushes.push(timeout)
      if (!realTimers) t.mock.timers.tick(250)
      return flushResult
    },
  })
  t.after(() => {
    monitoring.resetSentryWorkerSdkForTests()
  })
  for (const level of ['log', 'warn', 'error']) {
    t.mock.method(console, level, line => {
      const prefix = '[FX_MONITORING] '
      if (typeof line === 'string' && line.startsWith(prefix)) {
        const { timestamp, surface, runtime, environment, release, domain, ...event } = JSON.parse(line.slice(prefix.length))
        logs.push({ level, ...event })
      }
    })
  }
  if (!realTimers) t.mock.timers.enable({ apis: ['Date'], now: 10_000 })
  t.after(() => {
    const allowedFields = new Set([
      'level', 'signal', 'monitorSlug', 'status', 'attempt', 'reason', 'statusCode', 'error',
      'previousStatusCode', 'previousError',
    ])
    for (const event of logs.filter(event => event.signal.startsWith('canary_checkin'))) {
      assert.ok(Object.keys(event).every(field => allowedFields.has(field)), JSON.stringify(event))
    }
  })
  return { monitoring, captures, logs, flushes }
}

async function realTransportWorld(t, options) {
  const { makeCloudflareTransport } = await import('../node_modules/@sentry/cloudflare/build/esm/transport.js')
  const w = await checkInWorld(t, [], options)
  const dropped = []
  const client = { recordDroppedEvent(...args) { dropped.push(args) } }
  const transport = makeCloudflareTransport({
    url: URL,
    ...w.monitoring.getSentryWorkerOptions(ENV).transportOptions,
  })
  const sdk = {
    captureCheckIn(payload) {
      if (payload.status !== 'in_progress') w.captures.push(payload)
      void transport.send([{}, [[{ type: 'check_in' }, {
        check_in_id: payload.checkInId || CHECK_IN_ID,
        monitor_slug: payload.monitorSlug,
        status: payload.status,
      }]]])
      return CHECK_IN_ID
    },
    getClient: () => client,
    flush: timeout => transport.flush(timeout),
  }
  w.monitoring.setSentryWorkerSdkForTests(sdk)
  return { ...w, transport, sdk, dropped, client }
}

test('tracking fetch passes through the original response without consuming its body', async t => {
  const monitoring = await import('../worker/src/monitoring.mjs')
  const trackingFetch = monitoring.createCheckInTrackingFetch()
  const init = {
    method: 'POST',
    body: `{}\n{"type":"check_in"}\n{"check_in_id":"${CHECK_IN_ID}","status":"ok"}\n{"check_in_id":"${OTHER_CHECK_IN_ID}","status":"error"}`,
  }
  const response = new Response('accepted', { status: 202 })
  const fetch = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, URL)
    assert.equal(options, init)
    return response
  })

  assert.equal(await trackingFetch(URL, init), response)
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(response.bodyUsed, false)
})

test('tracking fetch rethrows the original rejection', async t => {
  const monitoring = await import('../worker/src/monitoring.mjs')
  const trackingFetch = monitoring.createCheckInTrackingFetch()
  const error = new Error('connection reset')
  t.mock.method(globalThis, 'fetch', async () => { throw error })

  await assert.rejects(trackingFetch(URL, {
    body: `{"check_in_id":"${CHECK_IN_ID}","status":"ok"}\n{"check_in_id":"${OTHER_CHECK_IN_ID}","status":"error"}`,
  }), failure => failure === error)
})

test('tracking fetch passes through bodies without check-ins and non-string bodies', async t => {
  const monitoring = await import('../worker/src/monitoring.mjs')
  const trackingFetch = monitoring.createCheckInTrackingFetch()
  const body = `{"check_in_id":"${CHECK_IN_ID}"}`
  const inputs = [
    undefined, {}, { body: null }, { body: '{"message":"event"}' },
    { body: new TextEncoder().encode(body) },
    { body: new String(body) },
    { body: { toString() { throw new Error('must not inspect non-string bodies') } } },
  ]
  const response = new Response(null, { status: 204 })
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, URL)
    assert.equal(init, inputs[fetch.mock.callCount()])
    return response
  })

  for (const init of inputs) {
    assert.equal(await trackingFetch(URL, init), response)
  }
  assert.equal(fetch.mock.callCount(), inputs.length)
})

test('Sentry Worker options install a tracking fetch that resolves global fetch at call time', async t => {
  const monitoring = await import('../worker/src/monitoring.mjs')
  const options = monitoring.getSentryWorkerOptions(ENV)
  assert.equal(typeof options.transportOptions.fetch, 'function')
  assert.equal(typeof options.transportOptions.recordDroppedEvent, 'function')
  const response = new Response(null, { status: 200 })
  const fetch = t.mock.method(globalThis, 'fetch', async () => response)

  assert.equal(await options.transportOptions.fetch(URL, {
    body: `{"check_in_id":"${CHECK_IN_ID}"}`,
  }), response)
  assert.equal(fetch.mock.callCount(), 1)
})

for (const [finish, monitorSlug] of [
  ['finishFxCanaryCheckIn', 'resplit-currency-api-fx-canary'],
]) {
  for (const status of ['ok', 'error']) {
    test(`${finish} ${status}: a delivered first attempt captures and flushes once`, async t => {
      const w = await checkInWorld(t, [{ statusCode: 299 }])
      assert.equal(await w.monitoring[finish](CHECK_IN_ID, status, 9_000, ENV), true)
      assert.deepEqual(w.captures, [{ checkInId: CHECK_IN_ID, monitorSlug, status, duration: 1 }])
      assert.deepEqual(w.flushes, [2_000])
      assert.deepEqual(w.logs, [{
        level: 'log', signal: 'canary_checkin_delivered', monitorSlug, status, statusCode: 299, attempt: 1,
      }])
    })

    test(`${finish} ${status}: a dropped check-in retries the same id with a fresh duration`, async t => {
      const w = await checkInWorld(t, [undefined, { statusCode: 200 }])
      assert.equal(await w.monitoring[finish](CHECK_IN_ID, status, 9_000, ENV), true)
      assert.deepEqual(w.captures, [
        { checkInId: CHECK_IN_ID, monitorSlug, status, duration: 1 },
        { checkInId: CHECK_IN_ID, monitorSlug, status, duration: 1.25 },
      ])
      assert.deepEqual(w.flushes, [2_000, 2_000])
      assert.deepEqual(w.logs, [
        { level: 'warn', signal: 'canary_checkin_undelivered', monitorSlug, status, attempt: 1, reason: 'not_sent' },
        { level: 'log', signal: 'canary_checkin_delivered', monitorSlug, status, statusCode: 200, attempt: 2 },
      ])
    })

    test(`${finish} ${status}: a rate-limited delivery stops without retrying`, async t => {
      const w = await checkInWorld(t, [{ statusCode: 429 }])
      assert.equal(await w.monitoring[finish](CHECK_IN_ID, status, 9_000, ENV), false)
      assert.equal(w.captures.length, 1)
      assert.ok(w.captures.every(payload => payload.checkInId === CHECK_IN_ID && payload.monitorSlug === monitorSlug && payload.status === status))
      assert.deepEqual(w.flushes, [2_000])
      assert.deepEqual(w.logs, [
        { level: 'error', signal: 'canary_checkin_unconfirmed', monitorSlug, status, attempt: 1, reason: 'rate_limited', statusCode: 429 },
      ])
    })

    test(`${finish} ${status}: network failures stay unconfirmed after one retry`, async t => {
      const w = await checkInWorld(t, [{ error: 'connection reset' }, { error: 'connection reset' }])
      assert.equal(await w.monitoring[finish](CHECK_IN_ID, status, 9_000, ENV), false)
      assert.equal(w.captures.length, 2)
      assert.deepEqual(w.flushes, [2_000, 2_000])
      assert.deepEqual(w.logs, [
        { level: 'warn', signal: 'canary_checkin_undelivered', monitorSlug, status, attempt: 1, reason: 'network_error', error: 'connection reset' },
        { level: 'error', signal: 'canary_checkin_unconfirmed', monitorSlug, status, attempt: 2, reason: 'network_error', error: 'connection reset', previousError: 'connection reset' },
      ])
    })
  }

  test(`${finish} skips absent check-ins and disabled monitoring`, async t => {
    const w = await checkInWorld(t, [])
    assert.equal(await w.monitoring[finish](null, 'ok', 9_000, ENV), false)
    assert.equal(await w.monitoring[finish](CHECK_IN_ID, 'ok', 9_000, {}), false)
    assert.deepEqual(w.captures, [])
    assert.deepEqual(w.flushes, [])
    assert.deepEqual(w.logs, [])
  })
}

test('a true flush result without delivery does not confirm either attempt', async t => {
  const w = await checkInWorld(t, [])
  assert.equal(await w.monitoring.finishFxCanaryCheckIn(CHECK_IN_ID, 'ok', 9_000, ENV), false)
  assert.equal(w.captures.length, 2)
  assert.deepEqual(w.logs.map(({ level, signal, reason }) => ({ level, signal, reason })), [
    { level: 'warn', signal: 'canary_checkin_undelivered', reason: 'not_sent' },
    { level: 'error', signal: 'canary_checkin_unconfirmed', reason: 'not_sent' },
  ])
})

test('an earlier in-progress delivery cannot confirm an unsent terminal check-in', async t => {
  const w = await checkInWorld(t)
  t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200 }))
  await w.monitoring.createCheckInTrackingFetch()(URL, {
    body: JSON.stringify({ check_in_id: CHECK_IN_ID, status: 'in_progress' }),
  })
  assert.equal(await w.monitoring.finishFxCanaryCheckIn(CHECK_IN_ID, 'ok', 9_000, ENV), false)
  assert.equal(w.captures.length, 2)
  assert.ok(w.logs.every(event => event.reason === 'not_sent'))
})

test('a late in-progress 200 cannot overwrite a terminal rejection in the real transport', async t => {
  const w = await realTransportWorld(t)
  let releaseStart
  const startResponse = new Promise(resolve => { releaseStart = resolve })
  t.after(() => releaseStart(new Response(null, { status: 200 })))
  const requests = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const payload = JSON.parse(init.body.split('\n')[2])
    requests.push(payload.status)
    if (payload.status === 'in_progress') return startResponse
    setImmediate(() => releaseStart(new Response(null, { status: 200 })))
    return new Response(null, { status: 503 })
  })

  assert.equal(w.monitoring.startFxCanaryCheckIn(ENV), CHECK_IN_ID)
  assert.equal(await w.monitoring.finishFxCanaryCheckIn(CHECK_IN_ID, 'ok', 9_000, ENV), false)
  assert.equal(w.captures.length, 2)
  assert.deepEqual(requests, ['in_progress', 'ok', 'ok'])
  assert.deepEqual(w.logs.map(({ signal, reason, statusCode, attempt }) => ({ signal, reason, statusCode, attempt })), [
    { signal: 'canary_checkin_undelivered', reason: 'rejected', statusCode: 503, attempt: 1 },
    { signal: 'canary_checkin_unconfirmed', reason: 'rejected', statusCode: 503, attempt: 2 },
  ])
})

test('a false flush result does not hide a confirmed delivery', async t => {
  const w = await checkInWorld(t, [{ statusCode: 200 }], { flushResult: false })
  assert.equal(await w.monitoring.finishFxCanaryCheckIn(CHECK_IN_ID, 'ok', 9_000, ENV), true)
  assert.equal(w.captures.length, 1)
  assert.equal(w.logs.at(-1).signal, 'canary_checkin_delivered')
  assert.equal(w.logs.at(-1).attempt, 1)
})

test('overlapping real transport flushes confirm each terminal fetch without duplicate sends', async t => {
  const w = await realTransportWorld(t)
  let resolveBothCaptured, resolveDrainStarted
  const bothCaptured = new Promise(resolve => { resolveBothCaptured = resolve })
  const drainStarted = new Promise(resolve => { resolveDrainStarted = resolve })
  let flushCount = 0, emptyFlushResult
  const capture = w.sdk.captureCheckIn
  w.sdk.captureCheckIn = payload => {
    capture(payload)
    if (w.captures.length === 2) resolveBothCaptured()
  }
  w.sdk.flush = async timeout => {
    if (++flushCount === 1) {
      await bothCaptured
      const flushing = w.transport.flush(timeout)
      resolveDrainStarted()
      return flushing
    }
    await drainStarted
    emptyFlushResult = await w.transport.flush(timeout)
    return emptyFlushResult
  }
  const requests = []
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body.split('\n')[2]).check_in_id)
    await new Promise(resolve => setTimeout(resolve, 20))
    return new Response(null, { status: 200 })
  })

  const results = await Promise.all([
    w.monitoring.finishFxCanaryCheckIn(CHECK_IN_ID, 'ok', 9_000, ENV),
    w.monitoring.finishFxCanaryCheckIn(OTHER_CHECK_IN_ID, 'ok', 9_000, ENV),
  ])
  assert.equal(emptyFlushResult, true)
  assert.deepEqual(results, [true, true])
  assert.equal(w.captures.filter(payload => payload.checkInId === OTHER_CHECK_IN_ID).length, 1)
  assert.deepEqual(requests.sort(), [CHECK_IN_ID, OTHER_CHECK_IN_ID].sort())
  assert.equal(w.captures.length, 2)
  assert.deepEqual(w.logs.map(({ signal, attempt }) => ({ signal, attempt })), [
    { signal: 'canary_checkin_delivered', attempt: 1 },
    { signal: 'canary_checkin_delivered', attempt: 1 },
  ])
})

test('a real terminal 200 wins over a concurrent rate-limited monitor drop', async t => {
  const w = await realTransportWorld(t)
  const { recordDroppedEvent } = w.monitoring.getSentryWorkerOptions(ENV).transportOptions
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    await new Promise(resolve => setImmediate(resolve))
    recordDroppedEvent('ratelimit_backoff', 'monitor')
    return new Response(null, { status: 200 })
  })

  assert.equal(await w.monitoring.finishFxCanaryCheckIn(CHECK_IN_ID, 'ok', 9_000, ENV), true)
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(w.captures.length, 1)
  assert.deepEqual(w.dropped, [['ratelimit_backoff', 'monitor', undefined]])
  assert.deepEqual(w.logs, [{
    level: 'log', signal: 'canary_checkin_delivered', monitorSlug: 'resplit-currency-api-fx-canary',
    status: 'ok', attempt: 1, statusCode: 200,
  }])
})

for (const headers of [
  { 'X-Sentry-Rate-Limits': '60:error:key' },
  { 'Retry-After': '5' },
]) {
  test(`a real transport 200 with ${Object.keys(headers)[0]} is delivered on attempt 1`, async t => {
    const w = await realTransportWorld(t)
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200, headers }))

    assert.equal(await w.monitoring.finishFxCanaryCheckIn(CHECK_IN_ID, 'ok', 9_000, ENV), true)
    assert.equal(fetch.mock.callCount(), 1)
    assert.equal(w.captures.length, 1)
    assert.deepEqual(w.logs, [{
      level: 'log', signal: 'canary_checkin_delivered', monitorSlug: 'resplit-currency-api-fx-canary',
      status: 'ok', attempt: 1, statusCode: 200,
    }])
  })
}

for (const [statusCode, headers, limited] of [
  [429, {}, true],
  [200, { 'X-Sentry-Rate-Limits': '60:monitor:key' }, true],
  [200, { 'Retry-After': '5' }, true],
  [200, { 'X-Sentry-Rate-Limits': '60:error:key' }, false],
]) {
  test(`an earlier in-progress ${statusCode} ${JSON.stringify(headers)} follows SDK monitor backoff`, async t => {
    const w = await realTransportWorld(t)
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: statusCode, headers }))
    assert.equal(w.monitoring.startFxCanaryCheckIn(ENV), CHECK_IN_ID)
    assert.equal(await w.transport.flush(2_000), true)

    assert.equal(await w.monitoring.finishFxCanaryCheckIn(CHECK_IN_ID, 'ok', 9_000, ENV), !limited)
    assert.equal(fetch.mock.callCount(), limited ? 1 : 2)
    assert.equal(w.captures.length, 1)
    assert.deepEqual(w.dropped, limited ? [['ratelimit_backoff', 'monitor', undefined]] : [])
    assert.deepEqual(w.logs, [limited ? {
      level: 'error', signal: 'canary_checkin_unconfirmed', monitorSlug: 'resplit-currency-api-fx-canary',
      status: 'ok', attempt: 1, reason: 'rate_limited',
    } : {
      level: 'log', signal: 'canary_checkin_delivered', monitorSlug: 'resplit-currency-api-fx-canary',
      status: 'ok', attempt: 1, statusCode: 200,
    }])
  })
}

test('the drop callback forwards every reason, category and count with the client receiver', async t => {
  const w = await realTransportWorld(t)
  const calls = []
  w.client.recordDroppedEvent = function (...args) { calls.push({ receiver: this, args }) }
  const { recordDroppedEvent } = w.monitoring.getSentryWorkerOptions(ENV).transportOptions
  recordDroppedEvent('ratelimit_backoff', 'error', 3)
  recordDroppedEvent('network_error', 'monitor', 2)
  recordDroppedEvent('ratelimit_backoff', 'monitor', 4)
  assert.deepEqual(calls, [
    { receiver: w.client, args: ['ratelimit_backoff', 'error', 3] },
    { receiver: w.client, args: ['network_error', 'monitor', 2] },
    { receiver: w.client, args: ['ratelimit_backoff', 'monitor', 4] },
  ])
  w.sdk.captureCheckIn = payload => { w.captures.push(payload) }
  assert.equal(await w.monitoring.finishFxCanaryCheckIn(CHECK_IN_ID, 'ok', 9_000, ENV), false)
  assert.equal(w.captures.length, 2)
  assert.ok(w.logs.every(event => event.reason === 'not_sent'))
})

test('only rate-limit backoff for monitors prevents an unsent terminal retry', async t => {
  const w = await checkInWorld(t)
  const { recordDroppedEvent } = w.monitoring.getSentryWorkerOptions(ENV).transportOptions
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected fetch') })
  for (const [reason, category, limited] of [
    ['network_error', 'monitor', false],
    ['ratelimit_backoff', 'error', false],
    ['ratelimit_backoff', 'monitor', true],
  ]) {
    w.captures.length = 0
    w.logs.length = 0
    w.monitoring.setSentryWorkerSdkForTests({
      captureCheckIn(payload) {
        w.captures.push(payload)
        recordDroppedEvent(reason, category)
      },
      async flush() { return true },
    })

    assert.equal(await w.monitoring.finishFxCanaryCheckIn(CHECK_IN_ID, 'ok', 9_000, ENV), false)
    assert.equal(w.captures.length, limited ? 1 : 2, `${reason}/${category}`)
    assert.deepEqual(w.logs.map(({ signal, reason, attempt }) => ({ signal, reason, attempt })), limited ? [
      { signal: 'canary_checkin_unconfirmed', reason: 'rate_limited', attempt: 1 },
    ] : [
      { signal: 'canary_checkin_undelivered', reason: 'not_sent', attempt: 1 },
      { signal: 'canary_checkin_unconfirmed', reason: 'not_sent', attempt: 2 },
    ], `${reason}/${category}`)
  }
  assert.equal(fetch.mock.callCount(), 0)
})

test('a real transport retries a 503 once and reports it when the retry delivers', async t => {
  const w = await realTransportWorld(t)
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, {
    status: fetch.mock.callCount() === 0 ? 503 : 200,
  }))

  assert.equal(await w.monitoring.finishFxCanaryCheckIn(CHECK_IN_ID, 'ok', 9_000, ENV), true)
  assert.equal(fetch.mock.callCount(), 2)
  assert.equal(w.captures.length, 2)
  assert.deepEqual(w.logs, [
    { level: 'warn', signal: 'canary_checkin_undelivered', monitorSlug: 'resplit-currency-api-fx-canary', status: 'ok', attempt: 1, reason: 'rejected', statusCode: 503 },
    { level: 'log', signal: 'canary_checkin_delivered', monitorSlug: 'resplit-currency-api-fx-canary', status: 'ok', attempt: 2, statusCode: 200, previousStatusCode: 503 },
  ])
})

test('the real Cloudflare client confirms a fetch started asynchronously by its flush', async t => {
  const { CloudflareClient } = await import('@sentry/cloudflare')
  const { makeCloudflareTransport } = await import('../node_modules/@sentry/cloudflare/build/esm/transport.js')
  const w = await checkInWorld(t, [], { realTimers: true })
  const client = new CloudflareClient({
    ...w.monitoring.getSentryWorkerOptions({ SENTRY_DSN: 'https://public@sentry.example/1' }),
    transport: makeCloudflareTransport,
    integrations: [],
  })
  t.after(() => client.dispose())
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200 }))
  w.monitoring.setSentryWorkerSdkForTests({
    captureCheckIn(payload) {
      w.captures.push(payload)
      return client.captureCheckIn(payload)
    },
    getClient: () => client,
    flush: timeout => client.flush(timeout),
  })

  assert.equal(await w.monitoring.finishFxCanaryCheckIn(CHECK_IN_ID, 'ok', Date.now(), ENV), true)
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(w.captures.length, 1)
  assert.equal(w.logs.at(-1).signal, 'canary_checkin_delivered')
})

test('a never-settling real terminal fetch stops as pending at the four-second bound without retrying', async t => {
  const w = await realTransportWorld(t)
  const fetch = t.mock.method(globalThis, 'fetch', () => new Promise(() => {}))
  t.mock.timers.reset()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 })
  const timeouts = []
  const setTimer = globalThis.setTimeout
  t.mock.method(globalThis, 'setTimeout', (callback, delay, ...args) => {
    timeouts.push(delay)
    return setTimer(callback, delay, ...args)
  })
  let settled = false
  const finishing = w.monitoring.finishFxCanaryCheckIn(CHECK_IN_ID, 'ok', 9_000, ENV)
    .then(result => { settled = true; return result })
  t.mock.timers.tick(2_000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled, false, JSON.stringify({ logs: w.logs, timeouts, fetches: fetch.mock.callCount() }))
  t.mock.timers.tick(1_999)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(settled, false)
  t.mock.timers.tick(1)

  assert.equal(await finishing, false)
  assert.deepEqual(timeouts, [2_000, 2_000])
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(w.captures.length, 1)
  assert.deepEqual(w.logs.filter(event => event.signal.startsWith('canary_checkin')), [{
    level: 'error', signal: 'canary_checkin_unconfirmed', monitorSlug: 'resplit-currency-api-fx-canary',
    status: 'ok', attempt: 1, reason: 'pending',
  }])
})

test('a timed-out real terminal fetch cannot confirm a later unsent attempt when it settles', async t => {
  const w = await realTransportWorld(t)
  let releaseFetch
  const response = new Promise(resolve => { releaseFetch = resolve })
  t.after(() => releaseFetch(new Response(null, { status: 200 })))
  const fetch = t.mock.method(globalThis, 'fetch', () => response)
  t.mock.timers.reset()
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 })
  const finishing = w.monitoring.finishFxCanaryCheckIn(CHECK_IN_ID, 'ok', 9_000, ENV)
  t.mock.timers.tick(2_000)
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(2_000)
  assert.equal(await finishing, false)
  assert.equal(w.logs.at(-1).reason, 'pending')

  releaseFetch(new Response(null, { status: 200 }))
  await new Promise(resolve => setImmediate(resolve))
  w.sdk.captureCheckIn = payload => { w.captures.push(payload) }
  w.sdk.flush = async () => true
  w.logs.length = 0
  assert.equal(await w.monitoring.finishFxCanaryCheckIn(CHECK_IN_ID, 'ok', 9_000, ENV), false)
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(w.captures.length, 3)
  assert.deepEqual(w.logs.map(event => event.reason), ['not_sent', 'not_sent'])
})

test('a superseded fetch does not delete a newer delivery promise for the same id', async t => {
  const w = await checkInWorld(t)
  let releaseFetch
  const response = new Promise(resolve => { releaseFetch = resolve })
  t.after(() => releaseFetch(new Response(null, { status: 503 })))
  t.mock.method(globalThis, 'fetch', () => response)
  const fetching = w.monitoring.createCheckInTrackingFetch()(URL, {
    body: JSON.stringify({ check_in_id: CHECK_IN_ID, status: 'ok' }),
  })
  w.monitoring.setCheckInDeliveryForTests(CHECK_IN_ID, { statusCode: 200 })
  releaseFetch(new Response(null, { status: 503 }))
  await fetching

  assert.equal(await w.monitoring.finishFxCanaryCheckIn(CHECK_IN_ID, 'ok', 9_000, ENV), true)
  assert.equal(w.logs.at(-1).statusCode, 200)
  assert.equal(await w.monitoring.finishFxCanaryCheckIn(CHECK_IN_ID, 'ok', 9_000, ENV), false)
  assert.equal(w.logs.at(-1).reason, 'not_sent')
})

test('a fast real terminal fetch confirms in under 500 ms with real timers', async t => {
  const w = await realTransportWorld(t, { realTimers: true })
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    await new Promise(resolve => setTimeout(resolve, 20))
    return new Response(null, { status: 200 })
  })
  const start = performance.now()
  assert.equal(await w.monitoring.finishFxCanaryCheckIn(CHECK_IN_ID, 'ok', Date.now() - 1_000, ENV), true)
  const elapsed = performance.now() - start
  assert.ok(elapsed < 500, `confirmation took ${elapsed} ms`)
  assert.equal(fetch.mock.callCount(), 1)
  assert.equal(w.captures.length, 1)
})

for (const rejection of [false, true]) {
  test(`a flush timeout waits for a pending terminal fetch ${rejection ? 'rejection' : '200'} through the mock SDK`, async t => {
    const w = await checkInWorld(t, [])
    const trackingFetch = w.monitoring.createCheckInTrackingFetch()
    const pending = []
    t.mock.method(globalThis, 'fetch', async () => {
      await new Promise(resolve => setTimeout(resolve, 20))
      if (rejection) throw new Error('connection reset')
      return new Response(null, { status: 200 })
    })
    w.monitoring.setSentryWorkerSdkForTests({
      captureCheckIn(payload) {
        w.captures.push(payload)
        pending.push(trackingFetch(URL, { body: JSON.stringify({ check_in_id: payload.checkInId, status: payload.status }) }).catch(() => {}))
      },
      async flush() { return false },
    })

    const result = await w.monitoring.finishFxCanaryCheckIn(CHECK_IN_ID, 'ok', 9_000, ENV)
    await Promise.all(pending)
    assert.equal(result, !rejection)
    assert.equal(w.captures.length, rejection ? 2 : 1)
    assert.deepEqual(w.logs.filter(event => event.signal.startsWith('canary_checkin')).map(({ signal, attempt, reason }) => ({ signal, attempt, reason })), rejection ? [
      { signal: 'canary_checkin_undelivered', attempt: 1, reason: 'network_error' },
      { signal: 'canary_checkin_unconfirmed', attempt: 2, reason: 'network_error' },
    ] : [{ signal: 'canary_checkin_delivered', attempt: 1, reason: undefined }])
  })
}

for (const statusCode of [200, 299, 300]) {
  test(`an error terminal check-in uses the real tracking fetch and classifies HTTP ${statusCode}`, async t => {
    const w = await realTransportWorld(t)
    const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: statusCode }))

    assert.equal(await w.monitoring.finishFxCanaryCheckIn(CHECK_IN_ID, 'error', 9_000, ENV), statusCode < 300)
    assert.ok(w.captures.every(payload => payload.status === 'error'))
    assert.equal(fetch.mock.callCount(), statusCode < 300 ? 1 : 2)
    assert.deepEqual(w.logs.map(({ signal, reason, attempt, statusCode }) => ({ signal, reason, attempt, statusCode })), statusCode < 300 ? [
      { signal: 'canary_checkin_delivered', reason: undefined, attempt: 1, statusCode },
    ] : [
      { signal: 'canary_checkin_undelivered', reason: 'rejected', attempt: 1, statusCode },
      { signal: 'canary_checkin_unconfirmed', reason: 'rejected', attempt: 2, statusCode },
    ])
  })
}

for (const [delivery, previous] of [
  [{ statusCode: 503 }, { previousStatusCode: 503 }],
  [{ error: 'connection reset' }, { previousError: 'connection reset' }],
]) {
  test(`an unsent retry preserves the previous ${Object.keys(delivery)[0]}`, async t => {
    const w = await checkInWorld(t, [delivery])
    assert.equal(await w.monitoring.finishFxCanaryCheckIn(CHECK_IN_ID, 'ok', 9_000, ENV), false)
    assert.deepEqual(w.logs.at(-1), {
      level: 'error', signal: 'canary_checkin_unconfirmed', monitorSlug: 'resplit-currency-api-fx-canary',
      status: 'ok', attempt: 2, reason: 'not_sent', ...previous,
    })
  })
}

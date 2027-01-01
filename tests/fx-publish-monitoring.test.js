const test = require('node:test')
const assert = require('node:assert/strict')

test('fx-publish/monitoring: createPublishMonitoring tolerates missing env, whitespace DSN, and null sdk without throwing or retrying', async () => {
  const { createPublishMonitoring } = await import('../worker/src/fx-publish/monitoring.mjs')

  const logs = []
  const writeLine = (level, line) => logs.push({ level, line })

  // Missing env must not throw TypeError on env.SENTRY_DSN.
  const noEnv = createPublishMonitoring(undefined, null, { writeLine })
  assert.equal(noEnv.enabled, false)
  assert.equal(await noEnv.capture({ signal: 'daily_ok' }), false)
  assert.equal(noEnv.startCheckIn(), null)
  assert.equal(await noEnv.flush(), false)

  // Whitespace-only DSN must be treated as disabled.
  let sdkCalled = false
  const stubSdk = {
    withScope() { sdkCalled = true },
    captureException() { sdkCalled = true },
    captureMessage() { sdkCalled = true },
    captureCheckIn() { sdkCalled = true; return 'chk-1' },
    async flush() { sdkCalled = true; return true },
  }
  const blankDsn = createPublishMonitoring({ SENTRY_DSN: '   \t\n  ' }, stubSdk, { writeLine })
  assert.equal(blankDsn.enabled, false)
  assert.equal(await blankDsn.capture({ signal: 'daily_ok' }), false)
  assert.equal(sdkCalled, false)

  // Valid DSN with null sdk must disable cleanly instead of logging sdk_error retries.
  logs.length = 0
  const nullSdk = createPublishMonitoring({ SENTRY_DSN: 'https://key@o1.ingest.sentry.io/1' }, null, { writeLine })
  assert.equal(nullSdk.enabled, false)
  assert.equal(await nullSdk.capture({ signal: 'daily_err', error: new Error('boom') }), false)
  assert.equal(logs.length, 1)
  assert.equal(logs[0].line.includes('sentry_capture_retry'), false)
  assert.equal(logs[0].line.includes('sentry_delivery_unconfirmed'), false)
})

test('fx-publish/monitoring: finishCheckIn clamps negative duration and omits non-finite duration', async () => {
  const { createPublishMonitoring } = await import('../worker/src/fx-publish/monitoring.mjs')

  const capturedCheckIns = []
  const sdk = {
    withScope(fn) {
      fn({ setLevel() {}, setTag() {}, setContext() {} })
    },
    captureException() {},
    captureMessage() {},
    captureCheckIn(payload) {
      capturedCheckIns.push(payload)
      return 'chk-123'
    },
    async flush() {
      return true
    },
  }

  const mon = createPublishMonitoring(
    { SENTRY_DSN: 'https://key@o1.ingest.sentry.io/1' },
    sdk,
    { writeLine() {} }
  )
  assert.equal(mon.enabled, true)

  assert.equal(await mon.finishCheckIn({ checkInId: 'chk-1', status: 'ok', duration: -4.5 }), true)
  assert.equal(capturedCheckIns[0].duration, 0)

  assert.equal(await mon.finishCheckIn({ checkInId: 'chk-2', status: 'error', duration: Number.NaN }), true)
  assert.equal(Object.hasOwn(capturedCheckIns[1], 'duration'), false)

  assert.equal(await mon.finishCheckIn({ checkInId: 'chk-3', status: 'ok', duration: 12.5 }), true)
  assert.equal(capturedCheckIns[2].duration, 12.5)
})

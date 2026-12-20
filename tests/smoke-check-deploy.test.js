const assert = require('node:assert/strict')
const test = require('node:test')
const { verifyDeployedRelease } = require('../scripts/smoke-check-deploy')

const today = '2026-12-12'
const calendar = Array.from({ length: 30 }, (_, index) =>
  new Date(Date.UTC(2026, 10, 13 + index)).toISOString().slice(0, 10)
)
const missing = ['2026-11-21', '2026-12-03']
const recovered = calendar.filter(date => !missing.includes(date))

async function checkHistory(dates, metadata = {}, worker = null) {
  const warnings = []
  const latest = { date: today, rates: { usd: 1 } }
  const history = { points: dates.map(date => ({ date, rates: { usd: 1 } })) }
  const meta = {
    latestDate: today,
    historyDays: 30,
    archiveLatestDate: today,
    archiveGapCount: 6,
    availableSnapshotDates: ['2026-11-12', ...dates],
    availableHistoryDates: dates,
    ...metadata,
  }
  await verifyDeployedRelease({
    env: {},
    now: new Date(today + 'T12:00:00Z'),
    workerBase: worker ? 'https://fx.example.test' : null,
    fetchCloudflareState: async () => ({ latest, history, meta }),
    fetchJson: async url => {
      const { hostname, pathname } = new URL(url)
      if (hostname !== 'fx.example.test') return latest
      assert.ok(worker[pathname], `Unexpected request to ${pathname}`)
      return worker[pathname]
    },
    captureIssueFn: assert.fail,
    warn: message => warnings.push(message),
    log: () => {},
  })
  return warnings
}

test('a complete calendar passes with older archive gaps or legacy metadata', async () => {
  assert.deepEqual(await checkHistory(calendar), [])
  assert.deepEqual(await checkHistory(calendar, { availableHistoryDates: undefined }), [])
})

test('recovery names both missing UTC dates in a single warning', async () => {
  const warnings = await checkHistory(recovered)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /2026-11-21.*2026-12-03/)
})

test('30 rows cannot conceal a duplicate, a swapped pair or a day from another window', async () => {
  const [first, second, ...rest] = calendar
  for (const prefix of [[first, first], [second, first], ['2026-11-12', second]]) {
    await assert.rejects(checkHistory([...prefix, ...rest]), /history/)
  }
})

test('history must agree with the ordered metadata even when all rows are present', async () => {
  await assert.rejects(checkHistory(calendar, { availableHistoryDates: recovered }), /history/)
  await assert.rejects(checkHistory(recovered, { availableSnapshotDates: calendar }), /history/)
  for (const extra of [recovered[0], '2026-11-12']) {
    const availableHistoryDates = [extra, ...recovered]
    await assert.rejects(checkHistory(recovered, { availableHistoryDates }), /history/)
  }
})

test('a short history requires current archive evidence and the latest day', async () => {
  await assert.rejects(checkHistory(recovered, { archiveGapCount: 0 }), /history/)
  await assert.rejects(checkHistory(recovered, { availableHistoryDates: undefined }), /history/)
  await assert.rejects(checkHistory(recovered, { archiveLatestDate: '2026-12-11' }), /history/)
  await assert.rejects(checkHistory(calendar.slice(0, -1)), /history/)
})

function recoveryWorker() {
  const quote = { from: 'AED', to: 'USD', requestedDate: today, resolvedDate: today, rate: 0.27, resolutionKind: 'exact' }
  return {
    '/health': {
      ok: true, service: 'resplit-currency-api', environment: 'test', release: 'fixture', timestamp: today,
    },
    '/quote': quote,
    '/history': { points: calendar.slice(-3).map(date => ({ date, rate: quote.rate })) },
    '/coverage': {
      quote: { ...quote },
      historyCoverage: {
        requestedDays: 30, availableDays: 28, missingDayCount: 2, archiveGapCount: 2, archiveLatestDate: today,
      },
      freshness: { quoteResolvedLagDays: 0, archiveLatestLagDays: 0, staleAgainstAnchor: false },
      mismatchCount: 4,
      signals: ['history_range_incomplete', 'archive_gap_detected'],
    },
  }
}

test('a current coverage report cannot excuse a stale or fallback Worker quote', async () => {
  await checkHistory(recovered, {}, recoveryWorker())
  const worker = recoveryWorker()
  worker['/quote'].resolvedDate = '2026-12-11'
  await assert.rejects(checkHistory(recovered, {}, worker), /worker quote/)

  worker['/quote'].resolvedDate = today
  worker['/quote'].resolutionKind = 'prior_day_fallback'
  await assert.rejects(checkHistory(recovered, {}, worker), /worker quote/)
})

test('a current direct quote cannot excuse a stale quote inside coverage', async () => {
  const worker = recoveryWorker()
  worker['/coverage'].quote.resolvedDate = '2026-12-11'
  await assert.rejects(checkHistory(recovered, {}, worker), /worker coverage quote/)
})

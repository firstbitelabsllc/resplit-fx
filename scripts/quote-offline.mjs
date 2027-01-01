import assert from 'node:assert/strict'
import { buildFxQuoteResponse } from '../worker/src/fx-contract.mjs'
import { createMemoryR2Bucket, createR2ArchiveStore } from '../worker/src/fx-store.mjs'
import monday from '../tests/fixtures/parity/snapshots/2026-10-12.json' with { type: 'json' }
import wednesday from '../tests/fixtures/parity/snapshots/2026-10-14.json' with { type: 'json' }

// Leave Tuesday out so a receipt from that day must use Monday's rate.
const snapshots = [monday, wednesday]
const store = createR2ArchiveStore(createMemoryR2Bucket({
  'archive-manifest.json': {
    availableDates: snapshots.map(s => s.date),
    supportedCurrencies: Object.keys(monday.rates),
    earliestDate: monday.date,
    latestDate: wednesday.date,
    gapCount: 1,
  },
  'archive-years/2026.json': { year: '2026', base: 'eur', snapshots },
}))

for (const [date, source, kind] of [
  [monday.date, monday, 'exact'],
  ['2026-10-13', monday, 'prior_day_fallback'],
  [wednesday.date, wednesday, 'exact'],
]) {
  const quote = await buildFxQuoteResponse({ from: 'USD', to: 'JPY', date, store })
  assert.equal(quote.requestedDate, date)
  assert.equal(quote.resolvedDate, source.date)
  assert.equal(quote.resolutionKind, kind)
  assert.equal(quote.rate, source.rates.jpy / source.rates.usd)
  assert.equal(Boolean(quote.warning), kind !== 'exact')

  const yen = Math.round(100 * quote.rate)
  console.log(`${date}  100 USD ≈ ${yen} JPY  (rate ${quote.rate.toFixed(6)}, ${quote.resolutionKind}, source ${quote.resolvedDate})`)
  if (quote.warning) console.log(`  ${quote.warning}`)
}

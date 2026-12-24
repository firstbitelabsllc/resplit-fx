'use strict'

// Canonical FX cross-rate math.
//
// Shared by worker/src/fx-contract.mjs and worker/src/fx-publish/compact-publish.mjs
// so today's `latest.json` quotes and historical `archive-years/{year}.json`
// lookups produce bit-identical IEEE-754 rates with zero truncation drift.

function isValidPositiveRate(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/**
 * Compute the exact cross rate from `from` to `to` given a EUR-base rate map.
 *
 * @param {Record<string, number>} rates
 * @param {string} from
 * @param {string} to
 * @returns {number | null}
 */
function computeExactCrossRate(rates, from, to) {
  if (!rates || typeof rates !== 'object') return null
  const fromKey = String(from || '').trim().toLowerCase()
  const toKey = String(to || '').trim().toLowerCase()
  if (!fromKey || !toKey) return null

  if (fromKey === toKey) return 1
  if (fromKey === 'eur') {
    if (!Object.hasOwn(rates, toKey)) return null
    const rate = rates[toKey]
    return isValidPositiveRate(rate) ? rate : null
  }
  if (toKey === 'eur') {
    if (!Object.hasOwn(rates, fromKey)) return null
    const rate = rates[fromKey]
    if (!isValidPositiveRate(rate)) return null
    const inverse = 1 / rate
    return isValidPositiveRate(inverse) ? inverse : null
  }

  if (!Object.hasOwn(rates, fromKey) || !Object.hasOwn(rates, toKey)) return null
  const fromRate = rates[fromKey]
  const toRate = rates[toKey]
  if (!isValidPositiveRate(fromRate) || !isValidPositiveRate(toRate)) return null
  const cross = toRate / fromRate
  return isValidPositiveRate(cross) ? cross : null
}

/**
 * Compute exact cross rates from one base currency (`fromCode` / `fromRate`)
 * to every valid currency in a EUR-base rate table.
 *
 * When `fromCode` is supplied, self-rates are pinned to exact `1`, EUR->X
 * returns `toRate` directly, and X->EUR returns `1 / fromRate`, matching
 * `computeExactCrossRate(rates, fromCode, toCode)` bit-for-bit.
 *
 * @param {number} fromRate
 * @param {Record<string, number>} rates
 * @param {string | null} [fromCode]
 * @returns {Record<string, number>}
 */
function computeExactCrossRates(fromRate, rates, fromCode = null) {
  const output = {}
  if (!isValidPositiveRate(fromRate) || !rates || typeof rates !== 'object') {
    return output
  }

  const normalizedFrom = typeof fromCode === 'string' && fromCode.trim()
    ? fromCode.trim().toLowerCase()
    : null

  for (const [toCode, toRate] of Object.entries(rates)) {
    if (!isValidPositiveRate(toRate)) continue
    const normalizedTo = toCode.toLowerCase()
    let computed
    if (normalizedFrom && normalizedFrom === normalizedTo) {
      computed = 1
    } else if (normalizedFrom === 'eur') {
      computed = toRate
    } else if (normalizedTo === 'eur') {
      computed = 1 / fromRate
    } else {
      computed = toRate / fromRate
    }
    if (isValidPositiveRate(computed)) {
      output[toCode] = computed
    }
  }
  return output
}

module.exports = {
  computeExactCrossRate,
  computeExactCrossRates,
  isValidPositiveRate,
}

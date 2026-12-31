'use strict'

// Frankfurter v2 blended rates are the sole authoritative published source.
// Per-provider bank figures (`expand=providers`) and open.er-api.com values
// are never published; er-api may only be compared privately during transition.
const APP_PICKER_CURRENCIES = Object.freeze([
  'aed', 'ars', 'aud', 'bdt', 'bhd', 'brl', 'cad', 'chf', 'clp', 'cny',
  'cop', 'czk', 'dkk', 'egp', 'eur', 'gbp', 'hkd', 'huf', 'idr', 'ils',
  'inr', 'isk', 'jpy', 'krw', 'kwd', 'lkr', 'mad', 'mxn', 'myr', 'nok',
  'nzd', 'omr', 'pen', 'php', 'pkr', 'pln', 'qar', 'ron', 'sar', 'sek',
  'sgd', 'thb', 'try', 'twd', 'usd', 'vnd', 'zar'
])
const FRANKFURTER_SOURCE_ID = 'frankfurter-v2'
const FRANKFURTER_V2_QUOTES = APP_PICKER_CURRENCIES
  .filter((code) => code !== 'eur')
  .map((code) => code.toUpperCase())
  .join(',')

const PRIMARY_MIN_CURRENCIES = APP_PICKER_CURRENCIES.length
const SECONDARY_MIN_CURRENCIES = APP_PICKER_CURRENCIES.length
const PRIMARY_MAX_RATE_AGE_HOURS = 0
const PRIMARY_STALE_REFUSE_AGE_HOURS = 96
const SECONDARY_MAX_RATE_AGE_HOURS = 96
const WARN_TOLERANCE = 0.005
const LAGGED_SECONDARY_WARN_TOLERANCE = 0.02
const REFUSE_TOLERANCE = 0.05
const BASE_SELF_RATE_EPSILON = 1e-9
// Every currency in the app picker is protected: a missing, zero, negative, or
// >2x jumping rate in any picker currency refuses publishing for the day.
const PROTECTED_CORE_CURRENCIES = Object.freeze(new Set(APP_PICKER_CURRENCIES))
const MAX_QUARANTINED_ANOMALIES = 3

const ER_API_URL = 'https://open.er-api.com/v6/latest/EUR'
const FRANKFURTER_URL = `https://api.frankfurter.dev/v2/rates?base=EUR&quotes=${FRANKFURTER_V2_QUOTES}`

function isIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

const DECIMAL_TEXT = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i

function normalizeRates(rates) {
  const entries = Object.entries(rates || {})
    .map(([code, value]) => {
      // A string counts only when its whole text is a plain decimal: "1.23abc" and "0x10" are not rates.
      const rate = typeof value === 'string' && DECIMAL_TEXT.test(value.trim()) ? Number(value) : value
      return [code.toLowerCase(), rate]
    })
    .filter(([, value]) => Number.isFinite(value) && value > 0)
    .sort(([left], [right]) => left.localeCompare(right))
  return Object.fromEntries(entries)
}

/**
 * Carry forward a small set of non-core upstream gross jumps from the latest
 * trusted snapshot. Refusal is deliberately non-mutating so strict package
 * validation remains the hard publish gate for protected or unbounded faults.
 */
function quarantineGrossRateAnomalies({ candidateRates, priorTrustedSnapshot, maxRatio = 2.0 } = {}) {
  const rates = normalizeRates(candidateRates)
  if (!priorTrustedSnapshot) {
    return { rates, quarantinedAnomalies: [], gross: [], refused: false }
  }

  const priorRawRates = priorTrustedSnapshot.rates || priorTrustedSnapshot
  const priorRates = Object.fromEntries(
    Object.entries(priorRawRates || {}).map(([code, rate]) => [code.toLowerCase(), rate])
  )
  const priorDate = priorTrustedSnapshot.date || priorTrustedSnapshot.publishedDate || null
  const gross = []
  for (const [code, rate] of Object.entries(rates)) {
    if (!Object.hasOwn(priorRates, code)) continue
    const priorRate = priorRates[code]
    if (!Number.isFinite(priorRate) || priorRate <= 0) {
      gross.push({ code, priorRate, rate, ratio: null, invalidPrior: true })
      continue
    }
    const ratio = rate / priorRate
    if (ratio > maxRatio || ratio < 1 / maxRatio) {
      gross.push({ code, priorRate, rate, ratio, invalidPrior: false })
    }
  }

  const canQuarantine = gross.length > 0 &&
    gross.length <= MAX_QUARANTINED_ANOMALIES &&
    gross.every((entry) => !entry.invalidPrior && !PROTECTED_CORE_CURRENCIES.has(entry.code))
  if (!canQuarantine) {
    return { rates, quarantinedAnomalies: [], gross, refused: gross.length > 0 }
  }

  const quarantinedAnomalies = gross.map((entry) => ({
    code: entry.code,
    priorDate,
    priorRate: entry.priorRate,
    rejectedUpstreamRate: entry.rate,
    ratio: entry.ratio
  }))
  const quarantinedRates = { ...rates }
  for (const entry of gross) quarantinedRates[entry.code] = entry.priorRate
  return {
    rates: quarantinedRates,
    quarantinedAnomalies,
    gross,
    refused: false
  }
}

/**
 * Codes a published snapshot deliberately leaves out: named in its quarantine
 * streaks and absent from its rates. Any other missing code is a fault, and so
 * is a list that is over the limit or names a protected currency.
 */
function quarantineWithheldCodes({ rates, quarantinedStreaks } = {}) {
  const codes = Object.entries(quarantinedStreaks || {})
    .filter(([code, days]) => Number.isInteger(days) && days > 0 && !Object.hasOwn(rates || {}, code))
    .map(([code]) => code)
    .sort((left, right) => left.localeCompare(right))
  const allowed = codes.length <= MAX_QUARANTINED_ANOMALIES &&
    codes.every((code) => !PROTECTED_CORE_CURRENCIES.has(code))
  return allowed ? codes : []
}

function assertCoverage(source, rates, minimum) {
  const count = Object.keys(rates).length
  if (count < minimum) {
    throw new Error(`${source}: expected at least ${minimum} currencies, got ${count}`)
  }
}

function assertEurSelfRate(source, rates) {
  const eurRate = rates.eur
  if (!Number.isFinite(eurRate) || Math.abs(eurRate - 1) > BASE_SELF_RATE_EPSILON) {
    throw new Error(`${source}: EUR self-rate must equal 1`)
  }
}

function parseErApiDate(raw) {
  if (!raw || typeof raw !== 'string') return null
  const parsed = new Date(raw.trim())
  if (Number.isNaN(parsed.getTime())) return null
  return parsed.toISOString().slice(0, 10)
}

function parseErApiSnapshot(data, { minCurrencies = PRIMARY_MIN_CURRENCIES } = {}) {
  if (data?.result !== 'success') {
    throw new Error(`er-api: upstream result "${data?.result || 'missing'}"`)
  }
  if (String(data?.base_code || '').toUpperCase() !== 'EUR') {
    throw new Error(`er-api: unexpected base "${data?.base_code || 'missing'}", want EUR`)
  }

  const date = parseErApiDate(data?.time_last_update_utc)
  if (!date) {
    throw new Error('er-api: missing or invalid update date')
  }

  const rates = normalizeRates(data?.rates)
  assertEurSelfRate('er-api', rates)
  assertCoverage('er-api', rates, minCurrencies)
  const timeLastUpdateUtc = typeof data?.time_last_update_utc === 'string' && data.time_last_update_utc.trim()
    ? data.time_last_update_utc.trim()
    : null
  const timeNextUpdateUtc = typeof data?.time_next_update_utc === 'string' && data.time_next_update_utc.trim()
    ? data.time_next_update_utc.trim()
    : null
  return {
    source: 'er-api',
    date,
    rates,
    timeLastUpdateUtc,
    timeNextUpdateUtc
  }
}

function assertFrankfurterBlendedUrl(url) {
  let parsed
  try {
    parsed = new URL(String(url))
  } catch {
    throw new Error(`frankfurter-v2: invalid URL "${url}"`)
  }
  if (parsed.searchParams.has('expand')) {
    throw new Error('frankfurter-v2: expand parameter is forbidden; only blended rates may be published')
  }
  if (/\/providers(?:\/|$)/i.test(parsed.pathname)) {
    throw new Error('frankfurter-v2: provider endpoint is forbidden; only blended rates may be published')
  }
}

function parseStrictPositiveRate(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null
  }
  if (typeof value === 'string' && DECIMAL_TEXT.test(value.trim())) {
    const parsed = Number(value)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  }
  return null
}

function parseFrankfurterSnapshot(data, {
  minCurrencies = PRIMARY_MIN_CURRENCIES,
  requiredCurrencies = APP_PICKER_CURRENCIES
} = {}) {
  if (!Array.isArray(data) || data.length === 0) {
    throw new Error('frankfurter-v2: expected non-empty array of blended rate rows')
  }

  const rawRates = {}
  const datesByCode = {}
  for (const row of data) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) {
      throw new Error('frankfurter-v2: malformed rate row')
    }
    if (Object.hasOwn(row, 'providers') || Object.hasOwn(row, 'provider')) {
      throw new Error('frankfurter-v2: per-provider rate data is forbidden; only blended rates may be published')
    }
    if (String(row.base || '').toUpperCase() !== 'EUR') {
      throw new Error(`frankfurter-v2: unexpected base "${row.base || 'missing'}", want EUR`)
    }
    if (!isIsoDate(row.date)) {
      throw new Error(`frankfurter-v2: missing or invalid update date "${row.date || 'missing'}"`)
    }
    if (typeof row.quote !== 'string' || !/^[A-Za-z]{3}$/.test(row.quote.trim())) {
      throw new Error(`frankfurter-v2: invalid quote currency "${row.quote}"`)
    }
    const quote = row.quote.trim().toLowerCase()
    if (Object.hasOwn(rawRates, quote)) {
      throw new Error(`frankfurter-v2: duplicate quote currency "${quote}"`)
    }
    const rate = parseStrictPositiveRate(row.rate)
    if (rate === null) {
      throw new Error(`frankfurter-v2: invalid non-positive rate for ${quote.toUpperCase()}: ${JSON.stringify(row.rate)}`)
    }
    if (quote === 'eur') {
      if (Math.abs(rate - 1) > BASE_SELF_RATE_EPSILON) {
        throw new Error(`frankfurter-v2: EUR self-rate must equal 1, got ${rate}`)
      }
      rawRates.eur = 1
      continue
    }
    rawRates[quote] = rate
    datesByCode[quote] = row.date
  }

  rawRates.eur = 1
  const rates = Object.fromEntries(
    Object.entries(rawRates).sort(([left], [right]) => left.localeCompare(right))
  )

  assertEurSelfRate(FRANKFURTER_SOURCE_ID, rates)
  assertCoverage(FRANKFURTER_SOURCE_ID, rates, minCurrencies)

  if (Array.isArray(requiredCurrencies) && requiredCurrencies.length > 0) {
    const missingPicker = requiredCurrencies
      .map((code) => String(code).toLowerCase())
      .filter((code) => !Object.hasOwn(rates, code))
      .sort((left, right) => left.localeCompare(right))
    if (missingPicker.length > 0) {
      throw new Error(
        `frankfurter-v2: missing required picker currency(ies): ${missingPicker.join(', ')}`
      )
    }
  }

  const nonEurEntries = Object.entries(datesByCode)
  if (nonEurEntries.length === 0) {
    throw new Error('frankfurter-v2: empty non-base rate table')
  }
  let minDate = nonEurEntries[0][1]
  let maxDate = nonEurEntries[0][1]
  for (const [, date] of nonEurEntries) {
    if (date < minDate) minDate = date
    if (date > maxDate) maxDate = date
  }
  const laggedCurrencies = nonEurEntries
    .filter(([, date]) => date < maxDate)
    .map(([code]) => code)
    .sort((left, right) => left.localeCompare(right))

  return {
    source: FRANKFURTER_SOURCE_ID,
    date: minDate,
    upstreamDate: minDate,
    maxUpstreamDate: maxDate,
    laggedCurrencies,
    rates
  }
}

async function fetchErApiSnapshot({
  fetchJson,
  url = ER_API_URL,
  timeoutMs = 30_000,
  minCurrencies = SECONDARY_MIN_CURRENCIES
}) {
  const data = await fetchJson(url, timeoutMs)
  return parseErApiSnapshot(data, { minCurrencies })
}

async function fetchFrankfurterSnapshot({
  fetchJson,
  url = FRANKFURTER_URL,
  timeoutMs = 15_000,
  minCurrencies = PRIMARY_MIN_CURRENCIES,
  requiredCurrencies = APP_PICKER_CURRENCIES
}) {
  assertFrankfurterBlendedUrl(url)
  const data = await fetchJson(url, timeoutMs)
  return parseFrankfurterSnapshot(data, { minCurrencies, requiredCurrencies })
}

function snapshotAgeHours(sourceDate, publishDate) {
  if (!isIsoDate(sourceDate) || !isIsoDate(publishDate)) return null
  const source = new Date(`${sourceDate}T00:00:00Z`)
  const publish = new Date(`${publishDate}T00:00:00Z`)
  return Math.round((publish - source) / (60 * 60 * 1000))
}

function isFreshWithin(sourceDate, publishDate, maxAgeHours) {
  const ageHours = snapshotAgeHours(sourceDate, publishDate)
  return ageHours !== null && ageHours >= 0 && ageHours <= maxAgeHours
}

function isPrimaryFresh(sourceDate, publishDate) {
  return isFreshWithin(sourceDate, publishDate, PRIMARY_MAX_RATE_AGE_HOURS)
}

function isSecondaryFresh(sourceDate, publishDate) {
  return isFreshWithin(sourceDate, publishDate, SECONDARY_MAX_RATE_AGE_HOURS)
}

function findMissingCurrencyCodes(candidateRates, trustedRates) {
  const candidateCodes = new Set(
    Object.entries(candidateRates || {})
      .filter(([, rate]) => Number.isFinite(rate) && rate > 0)
      .map(([code]) => code.toLowerCase())
  )

  return Object.entries(trustedRates || {})
    .filter(([, rate]) => Number.isFinite(rate) && rate > 0)
    .map(([code]) => code.toLowerCase())
    .filter((code, index, codes) => codes.indexOf(code) === index)
    .filter((code) => !candidateCodes.has(code))
    .sort((left, right) => left.localeCompare(right))
}

function relativeDifference(left, right) {
  if (left === right) return 0
  const denominator = Math.min(left, right)
  if (!(denominator > 0)) return 1
  return Math.abs(left - right) / denominator
}

function crossCheckPairs(primary, secondary) {
  const pairs = []
  for (const [code, primaryValue] of Object.entries(primary || {})) {
    const secondaryValue = secondary?.[code]
    if (!(primaryValue > 0) || !(secondaryValue > 0)) continue
    pairs.push({
      code,
      relDiff: Number(relativeDifference(primaryValue, secondaryValue).toFixed(6))
    })
  }
  return pairs.sort((left, right) => left.code.localeCompare(right.code))
}

function describeSource(snapshot, publishDate, freshnessCheck) {
  const ageHours = snapshotAgeHours(snapshot.date, publishDate)
  return {
    source: snapshot.source,
    date: snapshot.date,
    currencyCount: Object.keys(snapshot.rates).length,
    fresh: freshnessCheck(snapshot.date, publishDate),
    ageHours
  }
}

function buildAgreement(primary, secondary) {
  const pairs = crossCheckPairs(primary.rates, secondary.rates)
  return {
    primaryDate: primary.date,
    secondaryDate: secondary.date,
    secondaryLagged: secondary.date < primary.date,
    intersectionCount: pairs.length,
    maxRelDiff: pairs.reduce((maximum, pair) => Math.max(maximum, pair.relDiff), 0),
    pairs
  }
}

function buildReconciliation({ primary, secondary, publishDate }) {
  // Only the authoritative blended primary (Frankfurter v2) is published.
  // Any secondary (e.g. private er-api transition check) is kept strictly
  // private in `privateComparison` and never published or substituted.
  const publishedSources = []
  if (primary) publishedSources.push(describeSource(primary, publishDate, isPrimaryFresh))
  const primaryFresh = primary && isPrimaryFresh(primary.date, publishDate)
  const secondaryFresh = secondary && isSecondaryFresh(secondary.date, publishDate)

  return {
    rates: primary?.rates || null,
    reconciliation: {
      publishedSource: primary?.source || null,
      publishedDate: primary?.date || null,
      upstreamDate: primary?.upstreamDate ?? primary?.date ?? null,
      stale: primary ? !primaryFresh : false,
      sources: publishedSources,
      agreement: null,
      privateComparison: primary && secondaryFresh ? buildAgreement(primary, secondary) : null
    }
  }
}

function evaluateCrossSourceAgreement(agreement, {
  warnTolerance = WARN_TOLERANCE,
  laggedSecondaryWarnTolerance = LAGGED_SECONDARY_WARN_TOLERANCE,
  refuseTolerance = REFUSE_TOLERANCE
} = {}) {
  if (!agreement || !Array.isArray(agreement.pairs)) {
    return { warns: [], refusals: [] }
  }

  const warnBand = agreement.secondaryLagged
    ? laggedSecondaryWarnTolerance
    : warnTolerance
  const warns = []
  const refusals = []
  for (const pair of agreement.pairs) {
    if (pair.relDiff > refuseTolerance) {
      refusals.push(pair)
    } else if (pair.relDiff > warnBand) {
      warns.push(pair)
    }
  }
  return { warns, refusals }
}

module.exports = {
  APP_PICKER_CURRENCIES,
  FRANKFURTER_SOURCE_ID,
  FRANKFURTER_V2_QUOTES,
  PRIMARY_MIN_CURRENCIES,
  SECONDARY_MIN_CURRENCIES,
  PRIMARY_MAX_RATE_AGE_HOURS,
  PRIMARY_STALE_REFUSE_AGE_HOURS,
  SECONDARY_MAX_RATE_AGE_HOURS,
  WARN_TOLERANCE,
  LAGGED_SECONDARY_WARN_TOLERANCE,
  REFUSE_TOLERANCE,
  BASE_SELF_RATE_EPSILON,
  PROTECTED_CORE_CURRENCIES,
  MAX_QUARANTINED_ANOMALIES,
  ER_API_URL,
  FRANKFURTER_URL,
  assertFrankfurterBlendedUrl,
  normalizeRates,
  quarantineGrossRateAnomalies,
  quarantineWithheldCodes,
  parseErApiDate,
  parseErApiSnapshot,
  parseFrankfurterSnapshot,
  fetchErApiSnapshot,
  fetchFrankfurterSnapshot,
  snapshotAgeHours,
  isFreshWithin,
  isPrimaryFresh,
  isSecondaryFresh,
  findMissingCurrencyCodes,
  relativeDifference,
  crossCheckPairs,
  buildReconciliation,
  evaluateCrossSourceAgreement
}

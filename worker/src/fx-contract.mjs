import {
  normalizeISODate,
  todayDateString,
} from './date-utils.mjs'
import {
  createHttpArchiveStore,
  DEFAULT_FX_FETCH_TIMEOUT_MS,
  MAX_FX_JSON_BYTES,
} from './fx-store.mjs'
import crossRate from '../../scripts/lib/cross-rate.js'

const { computeExactCrossRate } = crossRate

const DEFAULT_ASSET_BASE_URL = 'https://fx-archive.resplit.app'
const DEFAULT_STORAGE_FORMAT = 'compact'

export const DAY_MS = 86_400_000
export const MAX_FX_HISTORY_RANGE_DAYS = 366
export { DEFAULT_FX_FETCH_TIMEOUT_MS, MAX_FX_JSON_BYTES }

/**
 * @typedef {typeof fetch} FetchLike
 */

/**
 * @typedef {{
 *   generatedAt: string
 *   base: string
 *   earliestDate: string | null
 *   latestDate: string | null
 *   latestSha256?: string
 *   availableDates: string[]
 *   gapCount: number
 *   supportedCurrencies: string[]
 *   yearDigests?: Record<string, string>
 *   snapshotDigests?: Record<string, string>
 * }} ArchiveManifest
 */

/**
 * @typedef {{
 *   date: string
 *   base?: string
 *   rates: Record<string, number>
 *   sha256?: string
 * }} ArchiveSnapshot
 */

/**
 * @typedef {{
 *   year: string
 *   base: string
 *   snapshots: ArchiveSnapshot[]
 * }} ArchiveYear
 */

/**
 * @typedef {{
 *   from: string
 *   to: string
 *   requestedDate: string
 *   resolvedDate: string
 *   rate: number
 *   resolutionKind: 'exact' | 'prior_day_fallback' | 'today_fallback'
 *   warning: string | null
 * }} FxQuoteResponse
 */

/**
 * @typedef {{
 *   date: string
 *   rate: number
 * }} FxHistoryPoint
 */

/**
 * @typedef {{
 *   from: string
 *   to: string
 *   start: string
 *   end: string
 *   points: FxHistoryPoint[]
 *   coverage: {
 *     requestedDays: number
 *     availableDays: number
 *     missingDayCount: number
 *     returnedRange: {
 *       start: string | null
 *       end: string | null
 *     }
 *     archiveLatestDate: string | null
 *     archiveGapCount: number
 *     absentDates: FxAbsentDate[]
 *   }
 * }} FxHistoryResponse
 */

/**
 * An archive date whose snapshot lacks a valid rate for the pair.
 *
 * @typedef {{
 *   date: string
 *   currencies: string[]
 * }} FxAbsentDate
 */

function resolveStore({ store, baseUrl, fetchImpl, storageFormat }) {
  if (store) return store
  return createHttpArchiveStore({
    baseUrl: baseUrl || DEFAULT_ASSET_BASE_URL,
    fetchImpl,
    format: storageFormat || DEFAULT_STORAGE_FORMAT,
  })
}

async function loadManifestOrThrow(store) {
  const result = await store.readManifest()
  if (!result || !result.manifest) {
    throw new Error('FX archive manifest unavailable')
  }
  return result.manifest
}

/**
 * Fetch and validate the published FX archive manifest with the standard
 * timeout and streaming byte cap (supports R2, HTTP compact, and HTTP legacy).
 *
 * @param {{
 *   fetchImpl?: FetchLike
 *   baseUrl?: string
 *   store?: ReturnType<typeof createHttpArchiveStore> | null
 *   storageFormat?: 'compact' | 'legacy'
 * }} [options]
 * @returns {Promise<ArchiveManifest>}
 */
export async function fetchArchiveManifest({
  fetchImpl = fetch,
  baseUrl = DEFAULT_ASSET_BASE_URL,
  store = null,
  storageFormat = DEFAULT_STORAGE_FORMAT,
} = {}) {
  const activeStore = resolveStore({ store, baseUrl, fetchImpl, storageFormat })
  const manifest = await loadManifestOrThrow(activeStore)
  assertValidManifest(manifest)
  return /** @type {ArchiveManifest} */ (manifest)
}

/**
 * @param {{
 *   from: string
 *   to: string
 *   date: string
 *   fetchImpl?: FetchLike
 *   baseUrl?: string
 *   store?: ReturnType<typeof createHttpArchiveStore> | null
 *   storageFormat?: 'compact' | 'legacy'
 * }} options
 * @returns {Promise<FxQuoteResponse>}
 */
export async function buildFxQuoteResponse({
  from,
  to,
  date,
  fetchImpl = fetch,
  baseUrl = DEFAULT_ASSET_BASE_URL,
  store = null,
  storageFormat = DEFAULT_STORAGE_FORMAT,
}) {
  const fromCode = normalizeCurrencyCode(from)
  const toCode = normalizeCurrencyCode(to)
  const requestedDate = normalizeDate(date)
  const todayDate = todayDateString()
  const activeStore = resolveStore({ store, baseUrl, fetchImpl, storageFormat })

  if (fromCode === toCode) {
    await assertSameCurrencySupported(fromCode, activeStore)
    return {
      from: fromCode,
      to: toCode,
      requestedDate,
      resolvedDate: requestedDate,
      rate: 1,
      resolutionKind: 'exact',
      warning: null,
    }
  }

  /** @type {FxQuoteResponse | null} */
  let staleLatestFallback = null
  if (requestedDate === todayDate) {
    const latestQuote = await fetchLatestQuoteResponse({
      from: fromCode,
      to: toCode,
      requestedDate,
      store: activeStore,
    })
    if (latestQuote) {
      // On R2 stores, archive-manifest.json is the atomic commit point; if latest.json
      // trails today (e.g. mid-alias update), check manifest before returning a fallback.
      if (latestQuote.resolutionKind === 'exact' || activeStore.kind !== 'r2') {
        return latestQuote
      }
      staleLatestFallback = latestQuote
    }
  }

  /** @type {ArchiveManifest | null} */
  let manifest = null
  try {
    manifest = await loadManifestOrThrow(activeStore)
  } catch (manifestError) {
    if (staleLatestFallback) {
      return staleLatestFallback
    }
    const latestQuote = await fetchLatestQuoteResponse({
      from: fromCode,
      to: toCode,
      requestedDate,
      store: activeStore,
    })
    if (latestQuote) {
      return latestQuote
    }
    throw manifestError
  }
  assertValidManifest(manifest)
  assertManifestSupportsCurrencyCodes(manifest, fromCode, toCode)

  if (staleLatestFallback && manifest.latestDate <= staleLatestFallback.resolvedDate) {
    return staleLatestFallback
  }

  /** @type {FxQuoteResponse | null} */
  let historicalQuote
  try {
    historicalQuote = await fetchHistoricalQuoteResponse({
      manifest,
      from: fromCode,
      to: toCode,
      requestedDate,
      store: activeStore,
    })
  } catch (historicalError) {
    const latestQuote = await fetchLatestQuoteResponse({
      from: fromCode,
      to: toCode,
      requestedDate,
      store: activeStore,
    })
    if (latestQuote) {
      return latestQuote
    }
    throw historicalError
  }
  if (historicalQuote) {
    return historicalQuote
  }

  const latestQuote = await fetchLatestQuoteResponse({
    from: fromCode,
    to: toCode,
    requestedDate,
    store: activeStore,
  })
  if (latestQuote) {
    return latestQuote
  }

  throw new Error(`Latest quote unavailable for ${fromCode}->${toCode}`)
}

/**
 * @param {{
 *   from: string
 *   to: string
 *   start: string
 *   end: string
 *   fetchImpl?: FetchLike
 *   baseUrl?: string
 *   store?: ReturnType<typeof createHttpArchiveStore> | null
 *   storageFormat?: 'compact' | 'legacy'
 * }} options
 * @returns {Promise<FxHistoryResponse>}
 */
export async function buildFxHistoryResponse({
  from,
  to,
  start,
  end,
  fetchImpl = fetch,
  baseUrl = DEFAULT_ASSET_BASE_URL,
  store = null,
  storageFormat = DEFAULT_STORAGE_FORMAT,
}) {
  const fromCode = normalizeCurrencyCode(from)
  const toCode = normalizeCurrencyCode(to)
  const normalizedStart = normalizeDate(start)
  const normalizedEnd = normalizeDate(end)

  if (normalizedStart > normalizedEnd) {
    throw new Error(`Invalid date range: ${normalizedStart} > ${normalizedEnd}`)
  }

  assertHistoryRangeWithinLimit(normalizedStart, normalizedEnd)

  const activeStore = resolveStore({ store, baseUrl, fetchImpl, storageFormat })

  if (fromCode === toCode) {
    await assertSameCurrencySupported(fromCode, activeStore)
    const dates = enumerateDates(normalizedStart, normalizedEnd)
    return {
      from: fromCode,
      to: toCode,
      start: normalizedStart,
      end: normalizedEnd,
      points: dates.map(dateValue => ({ date: dateValue, rate: 1 })),
      coverage: {
        requestedDays: dates.length,
        availableDays: dates.length,
        missingDayCount: 0,
        returnedRange: {
          start: dates[0] ?? null,
          end: dates[dates.length - 1] ?? null,
        },
        archiveLatestDate: normalizedEnd,
        archiveGapCount: 0,
        absentDates: [],
      },
    }
  }

  const manifest = await loadManifestOrThrow(activeStore)
  assertValidManifest(manifest)
  assertManifestSupportsCurrencyCodes(manifest, fromCode, toCode)
  const requestedDates = enumerateDates(normalizedStart, normalizedEnd)
  const availableDates = [
    ...new Set(
      manifest.availableDates.filter(
        dateValue => dateValue >= normalizedStart && dateValue <= normalizedEnd
      )
    ),
  ].sort((lhs, rhs) => lhs.localeCompare(rhs))
  const years = [...new Set(availableDates.map(dateValue => dateValue.slice(0, 4)))]
  const yearPayloads = await Promise.all(
    years.map(async year => {
      const payload = await activeStore.readYear(year, {
        expectedSha256: manifest.yearDigests?.[year] ?? null,
        objectKey: manifest.yearKeys?.[year] ?? null,
        cacheTag: manifest.latestDate ?? null,
      })
      assertValidYearPayload(payload, year)
      return payload
    })
  )

  /** @type {Map<string, ArchiveSnapshot>} */
  const snapshotsByDate = new Map()
  for (const payload of yearPayloads) {
    for (const snapshot of payload.snapshots) {
      snapshotsByDate.set(snapshot.date, snapshot)
    }
  }

  /** @type {FxAbsentDate[]} */
  const absentDates = []
  const points = availableDates.flatMap(dateValue => {
    const snapshot = snapshotsByDate.get(dateValue)
    if (!snapshot) return []
    const rate = computeCrossRate(snapshot.rates, fromCode, toCode)
    if (!rate) {
      absentDates.push({ date: dateValue, currencies: findAbsentCurrencies(snapshot.rates, fromCode, toCode) })
      return []
    }
    return [{ date: dateValue, rate }]
  })

  return {
    from: fromCode,
    to: toCode,
    start: normalizedStart,
    end: normalizedEnd,
    points,
    coverage: {
      requestedDays: requestedDates.length,
      availableDays: points.length,
      missingDayCount: Math.max(requestedDates.length - points.length, 0),
      returnedRange: {
        start: points[0]?.date ?? null,
        end: points[points.length - 1]?.date ?? null,
      },
      archiveLatestDate: manifest.latestDate,
      archiveGapCount: computeRangeGapCount(availableDates),
      absentDates,
    },
  }
}

async function fetchHistoricalQuoteResponse({
  manifest,
  from,
  to,
  requestedDate,
  store,
}) {
  const candidateDates = [...manifest.availableDates]
    .filter(dateValue => dateValue <= requestedDate)
    .sort((lhs, rhs) => rhs.localeCompare(lhs))

  /** @type {Map<string, Map<string, ArchiveSnapshot>>} */
  const yearSnapshotCache = new Map()

  for (const historicalResolvedDate of candidateDates) {
    const year = historicalResolvedDate.slice(0, 4)
    let snapshotsByDate = yearSnapshotCache.get(year)
    if (!snapshotsByDate) {
      /** @type {ArchiveYear} */
      const yearPayload = await store.readYear(year, {
        expectedSha256: manifest.yearDigests?.[year] ?? null,
        objectKey: manifest.yearKeys?.[year] ?? null,
        cacheTag: manifest.latestDate ?? null,
      })
      assertValidYearPayload(yearPayload, year)
      snapshotsByDate = new Map(
        yearPayload.snapshots.map(snapshot => [snapshot.date, snapshot])
      )
      yearSnapshotCache.set(year, snapshotsByDate)
    }

    const snapshot = snapshotsByDate.get(historicalResolvedDate)
    if (!snapshot) continue

    const historicalRate = computeCrossRate(snapshot.rates, from, to)
    if (historicalRate === null) continue

    const resolutionKind =
      historicalResolvedDate === requestedDate ? 'exact' : 'prior_day_fallback'
    return {
      from,
      to,
      requestedDate,
      resolvedDate: historicalResolvedDate,
      rate: historicalRate,
      resolutionKind,
      warning:
        resolutionKind === 'prior_day_fallback'
          ? `Using ${historicalResolvedDate} rate for ${requestedDate}.`
          : null,
    }
  }

  return null
}

async function fetchLatestQuoteResponse({
  from,
  to,
  requestedDate,
  store,
}) {
  try {
    const todayDate = todayDateString()

    if (store.format === 'compact') {
      const latestPayload = await store.readLatest()
      if (
        !latestPayload ||
        typeof latestPayload !== 'object' ||
        String(latestPayload.base || '').toLowerCase() !== 'eur' ||
        !latestPayload.rates ||
        typeof latestPayload.rates !== 'object'
      ) {
        return null
      }
      const resolvedDate = normalizeDate(latestPayload.date)
      if (resolvedDate > todayDate) {
        return null
      }
      const latestRate = computeCrossRate(latestPayload.rates, from, to)
      if (typeof latestRate !== 'number' || !Number.isFinite(latestRate) || latestRate <= 0) {
        return null
      }
      const resolutionKind =
        resolvedDate === requestedDate
          ? 'exact'
          : requestedDate === todayDate
            ? 'prior_day_fallback'
            : 'today_fallback'
      return {
        from,
        to,
        requestedDate,
        resolvedDate,
        rate: latestRate,
        resolutionKind,
        warning: buildLatestWarning(requestedDate, resolvedDate, resolutionKind),
      }
    }

    const latestPayload = await store.readLatestForCurrency(from)
    const latestRate = latestPayload.rates[to.toLowerCase()]
    if (typeof latestRate !== 'number' || !Number.isFinite(latestRate) || latestRate <= 0) {
      return null
    }

    const latestFrom = normalizeCurrencyCode(latestPayload.from)
    const resolvedDate = normalizeDate(latestPayload.date)
    if (latestFrom !== from || resolvedDate > todayDate) {
      return null
    }

    const resolutionKind =
      resolvedDate === requestedDate
        ? 'exact'
        : requestedDate === todayDate
          ? 'prior_day_fallback'
          : 'today_fallback'

    return {
      from,
      to,
      requestedDate,
      resolvedDate,
      rate: latestRate,
      resolutionKind,
      warning: buildLatestWarning(requestedDate, resolvedDate, resolutionKind),
    }
  } catch {
    return null
  }
}

function assertValidManifest(manifest) {
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    !Array.isArray(manifest.availableDates) ||
    !Array.isArray(manifest.supportedCurrencies)
  ) {
    throw new Error('Malformed FX archive manifest')
  }
}

function assertValidYearPayload(payload, year) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.snapshots)) {
    throw new Error(`Malformed FX archive year payload for ${year}`)
  }
}

function computeCrossRate(rates, from, to) {
  return computeExactCrossRate(rates, from, to)
}

function findAbsentCurrencies(rates, from, to) {
  return [from, to].filter(code => {
    if (code === 'EUR') return false
    const rate = rates[code.toLowerCase()]
    return !(typeof rate === 'number' && Number.isFinite(rate) && rate > 0)
  })
}

function enumerateDates(start, end) {
  const dates = []
  let cursor = new Date(`${start}T00:00:00Z`)
  const endDate = new Date(`${end}T00:00:00Z`)

  while (cursor <= endDate) {
    dates.push(cursor.toISOString().slice(0, 10))
    cursor = new Date(cursor.getTime() + 24 * 60 * 60 * 1000)
  }

  return dates
}

function assertHistoryRangeWithinLimit(start, end) {
  const inclusiveDays = (Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY_MS + 1
  if (inclusiveDays > MAX_FX_HISTORY_RANGE_DAYS) {
    throw new Error(`Invalid date range: maximum ${MAX_FX_HISTORY_RANGE_DAYS} days`)
  }
}

export function normalizeCurrencyCode(value) {
  if (typeof value !== 'string') {
    throw new Error(`Invalid currency code: ${value}`)
  }
  const normalized = value.trim().toUpperCase()
  if (!/^[A-Z]{3}$/.test(normalized)) {
    throw new Error(`Invalid currency code: ${value}`)
  }
  return normalized
}

async function assertSameCurrencySupported(code, store) {
  if (code === 'USD') return

  let manifest
  try {
    manifest = await loadManifestOrThrow(store)
  } catch {
    return
  }
  if (
    !Array.isArray(manifest?.supportedCurrencies) ||
    manifest.supportedCurrencies.length === 0 ||
    manifest.supportedCurrencies.some(currency => typeof currency !== 'string')
  ) {
    return
  }
  assertManifestSupportsCurrencyCodes(manifest, code)
}

function assertManifestSupportsCurrencyCodes(manifest, ...codes) {
  if (
    !Array.isArray(manifest.supportedCurrencies) ||
    manifest.supportedCurrencies.some(currency => typeof currency !== 'string')
  ) {
    throw new Error('FX archive manifest supported currencies unavailable')
  }

  const supportedCurrencies = new Set(
    manifest.supportedCurrencies.map(currency => currency.toUpperCase())
  )
  for (const code of codes) {
    if (!supportedCurrencies.has(code)) {
      throw new Error(`Invalid currency code: ${code}`)
    }
  }
}

function normalizeDate(value) {
  return normalizeISODate(value)
}

function buildLatestWarning(requestedDate, resolvedDate, resolutionKind) {
  switch (resolutionKind) {
  case 'exact':
    return null
  case 'prior_day_fallback':
    return `Using latest available rate (${resolvedDate}) for ${requestedDate}.`
  case 'today_fallback':
    return `Using today’s rate (${resolvedDate}) because ${requestedDate} is unavailable.`
  }
}

function computeRangeGapCount(availableDates) {
  const sortedDates = [...availableDates].sort((lhs, rhs) => lhs.localeCompare(rhs))
  let gapCount = 0

  for (let index = 1; index < sortedDates.length; index += 1) {
    const previous = sortedDates[index - 1]
    const current = sortedDates[index]
    if (!previous || !current) continue
    const previousDate = new Date(`${previous}T00:00:00Z`)
    const currentDate = new Date(`${current}T00:00:00Z`)
    const diffDays = Math.round((currentDate.getTime() - previousDate.getTime()) / 86_400_000)
    if (diffDays > 1) {
      gapCount += diffDays - 1
    }
  }

  return gapCount
}

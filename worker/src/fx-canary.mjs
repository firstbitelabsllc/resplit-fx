import {
  buildFxCoverageReport,
  summarizeFxCoverageReport,
} from './fx-diagnostics.mjs'
import { fetchArchiveManifest } from './fx-contract.mjs'
import {
  dateDaysBefore,
  todayDateString,
} from './date-utils.mjs'

const DEFAULT_FX_CANARY_ANCHOR_OFFSETS = [0, 7, 30, 180]
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

/**
 * @param {Date} [today]
 * @returns {string[]}
 */
export function defaultFxCanaryAnchorDates(today = new Date()) {
  const todayDate = todayDateString(today)
  return [...new Set(
    DEFAULT_FX_CANARY_ANCHOR_OFFSETS.map((days) => dateDaysBefore(todayDate, days))
  )]
}

/**
 * Resolves default canary anchor dates against the archive manifest so an
 * accepted, isolated 1-day interior historical gap (strictly bracketed by
 * day-1 and day+1 inside earliestDate..latestDate) shifts only that historical
 * offset (7/30/180d) to day-1 instead of false-paging.
 *
 * Never shifts offset 0 (today), edge gaps, multi-day gaps, dates missing
 * day-1 or day+1, or dates already listed in availableDates.
 *
 * @param {{
 *   today?: Date
 *   baseUrl?: string
 *   store?: unknown
 *   storageFormat?: 'compact' | 'legacy'
 *   fetchImpl?: typeof fetch
 * }} [options]
 * @returns {Promise<{
 *   anchorDates: string[]
 *   adjustedHistoricalAnchors: Array<{ requestedDate: string, resolvedDate: string, reason: 'isolated_interior_archive_gap' }>
 * }>}
 */
export async function resolveDefaultFxCanaryAnchorDates({
  today = new Date(),
  baseUrl,
  store,
  storageFormat,
  fetchImpl = fetch,
} = {}) {
  const rawDates = defaultFxCanaryAnchorDates(today)
  if (rawDates.length <= 1) {
    return { anchorDates: rawDates, adjustedHistoricalAnchors: [] }
  }

  let manifest
  try {
    manifest = await fetchArchiveManifest({ baseUrl, store, storageFormat, fetchImpl })
  } catch {
    return { anchorDates: rawDates, adjustedHistoricalAnchors: [] }
  }

  if (typeof manifest.latestDate !== 'string' || !ISO_DATE_PATTERN.test(manifest.latestDate)) {
    return { anchorDates: rawDates, adjustedHistoricalAnchors: [] }
  }

  const validDates = manifest.availableDates
    .filter(date => typeof date === 'string' && ISO_DATE_PATTERN.test(date))
    .sort((lhs, rhs) => lhs.localeCompare(rhs))
  if (validDates.length === 0) {
    return { anchorDates: rawDates, adjustedHistoricalAnchors: [] }
  }

  const availableSet = new Set(validDates)
  const earliestDate = validDates[0]
  const latestDate = manifest.latestDate
  if (!availableSet.has(latestDate)) {
    return { anchorDates: rawDates, adjustedHistoricalAnchors: [] }
  }

  const todayDate = rawDates[0]
  const resolvedDates = [todayDate]
  const usedDates = new Set([todayDate])
  /** @type {Array<{ requestedDate: string, resolvedDate: string, reason: 'isolated_interior_archive_gap' }>} */
  const adjustedHistoricalAnchors = []

  for (const requestedDate of rawDates.slice(1)) {
    const prevDate = dateDaysBefore(requestedDate, 1)
    const nextDate = dateDaysBefore(requestedDate, -1)
    const isIsolatedInteriorGap =
      requestedDate < todayDate &&
      requestedDate > earliestDate &&
      requestedDate < latestDate &&
      !availableSet.has(requestedDate) &&
      availableSet.has(prevDate) &&
      availableSet.has(nextDate) &&
      !usedDates.has(prevDate)

    if (isIsolatedInteriorGap) {
      resolvedDates.push(prevDate)
      usedDates.add(prevDate)
      adjustedHistoricalAnchors.push({
        requestedDate,
        resolvedDate: prevDate,
        reason: 'isolated_interior_archive_gap',
      })
    } else {
      resolvedDates.push(requestedDate)
      usedDates.add(requestedDate)
    }
  }

  return { anchorDates: resolvedDates, adjustedHistoricalAnchors }
}

const DEFAULT_FX_CANARY_PAIRS = [
  { from: 'AED', to: 'USD' },
  { from: 'MYR', to: 'USD' },
  { from: 'EUR', to: 'USD' },
]

/**
 * @param {{
 *   pairs?: Array<{ from: string, to: string }>
 *   anchorDate?: string
 *   anchorDates?: string[]
 *   days?: number
 *   baseUrl?: string
 *   fetchImpl?: typeof fetch
 *   buildReport?: typeof buildFxCoverageReport
 * }} options
 */
export async function runFxCanary({
  pairs = DEFAULT_FX_CANARY_PAIRS,
  anchorDate,
  anchorDates,
  days = 30,
  baseUrl,
  store,
  storageFormat,
  fetchImpl = fetch,
  buildReport = buildFxCoverageReport,
} = {}) {
  const results = []
  let datesToCheck
  let adjustedHistoricalAnchors = []
  if (anchorDates !== undefined) {
    datesToCheck = anchorDates
  } else if (anchorDate) {
    datesToCheck = [anchorDate]
  } else if (buildReport === buildFxCoverageReport) {
    const resolved = await resolveDefaultFxCanaryAnchorDates({ baseUrl, store, storageFormat, fetchImpl })
    datesToCheck = resolved.anchorDates
    adjustedHistoricalAnchors = resolved.adjustedHistoricalAnchors
  } else {
    datesToCheck = defaultFxCanaryAnchorDates()
  }

  if (!Array.isArray(pairs) || pairs.length === 0) {
    return {
      checkedAt: new Date().toISOString(),
      ok: false,
      mismatchCount: 0,
      quoteMismatchCount: 0,
      failureCount: 1,
      error: 'FX canary received zero pairs to check',
      adjustedHistoricalAnchors,
      results,
    }
  }

  if (!Array.isArray(datesToCheck) || datesToCheck.length === 0) {
    return {
      checkedAt: new Date().toISOString(),
      ok: false,
      mismatchCount: 0,
      quoteMismatchCount: 0,
      failureCount: 1,
      error: 'FX canary received zero anchor dates to check',
      adjustedHistoricalAnchors,
      results,
    }
  }

  for (const pair of pairs) {
    for (const dateToCheck of datesToCheck) {
      try {
        const report = await buildReport({
          from: pair.from,
          to: pair.to,
          anchorDate: dateToCheck,
          days,
          baseUrl,
          store,
          storageFormat,
          fetchImpl,
        })
        const quote = report?.quote
        const hasValidQuote =
          Boolean(quote) &&
          typeof quote.resolvedDate === 'string' &&
          quote.resolvedDate.length > 0 &&
          typeof quote.rate === 'number' &&
          Number.isFinite(quote.rate) &&
          quote.rate > 0
        if (!hasValidQuote) {
          results.push({
            pair,
            anchorDate: dateToCheck,
            ok: false,
            report,
            error: 'FX canary report missing valid positive quote rate or resolvedDate',
          })
          continue
        }
        results.push({
          pair,
          anchorDate: dateToCheck,
          ok: report.quoteMismatchCount === 0,
          report,
          summary: summarizeFxCoverageReport(report),
        })
      } catch (error) {
        results.push({
          pair,
          anchorDate: dateToCheck,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  const mismatchCount = results.reduce(
    (total, result) => total + (result.report?.mismatchCount ?? 0),
    0
  )
  // The canary pages on quote correctness only. Historical coverage holes stay
  // reported via mismatchCount/signals but must not turn the cron red — a
  // single missing 2026-01 archive day kept every 180-day anchor failing while
  // every recent anchor resolved exactly.
  const quoteMismatchCount = results.reduce(
    (total, result) => total + (result.report?.quoteMismatchCount ?? 0),
    0
  )
  const failureCount = results.filter(result => result.error).length

  return {
    checkedAt: new Date().toISOString(),
    ok: results.length > 0 && quoteMismatchCount === 0 && failureCount === 0 && results.every(result => result.ok),
    mismatchCount,
    quoteMismatchCount,
    failureCount,
    adjustedHistoricalAnchors,
    results,
  }
}

const textEncoder = new TextEncoder()

function constantTimeStringEqual(provided, expected) {
  const left = textEncoder.encode(provided)
  const right = textEncoder.encode(expected)
  const maxLen = Math.max(left.length, right.length)
  let diff = left.length ^ right.length
  for (let index = 0; index < maxLen; index += 1) {
    diff |= (left[index] ?? 0) ^ (right[index] ?? 0)
  }
  return diff === 0
}

/**
 * @param {Request} request
 * @param {{ CRON_SECRET?: string }} env
 */
export function isAuthorizedCronRequest(request, env) {
  const secret = typeof env?.CRON_SECRET === 'string' ? env.CRON_SECRET : ''
  if (!secret || secret.trim().length === 0) return false

  const authorization = request.headers.get('authorization')
  if (typeof authorization !== 'string' || authorization.length === 0) return false
  return constantTimeStringEqual(authorization, `Bearer ${secret}`)
}

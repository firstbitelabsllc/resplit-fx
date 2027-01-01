import {
  buildFxHistoryResponse,
  buildFxQuoteResponse,
  DAY_MS,
  MAX_FX_HISTORY_RANGE_DAYS,
  normalizeCurrencyCode,
} from './fx-contract.mjs'
import {
  dateDaysBefore,
  normalizeISODate,
  todayDateString,
} from './date-utils.mjs'

/**
 * @typedef {typeof fetch} FetchLike
 */

/**
 * @param {{
 *   from: string
 *   to: string
 *   days?: number
 *   anchorDate?: string
 *   fetchImpl?: FetchLike
 *   baseUrl?: string
 * }} options
 */
export async function buildFxCoverageReport({
  from,
  to,
  days = 30,
  anchorDate,
  fetchImpl = fetch,
  baseUrl,
  store,
  storageFormat,
}) {
  const fromCode = normalizeCurrencyCode(from)
  const toCode = normalizeCurrencyCode(to)
  const normalizedAnchorDate = normalizeAnchorDate(anchorDate)
  const requestedDays = clampDays(days)
  const startDate = dateDaysBefore(normalizedAnchorDate, requestedDays - 1)

  const [quote, history] = await Promise.all([
    buildFxQuoteResponse({
      from: fromCode,
      to: toCode,
      date: normalizedAnchorDate,
      fetchImpl,
      baseUrl,
      store,
      storageFormat,
    }),
    buildFxHistoryResponse({
      from: fromCode,
      to: toCode,
      start: startDate,
      end: normalizedAnchorDate,
      fetchImpl,
      baseUrl,
      store,
      storageFormat,
    }),
  ])

  const freshness = buildFreshness(normalizedAnchorDate, quote, history)
  const signals = collectSignals(quote, history, freshness)

  return {
    checkedAt: new Date().toISOString(),
    from: fromCode,
    to: toCode,
    anchorDate: normalizedAnchorDate,
    requestedDays,
    quote,
    historyCoverage: history.coverage,
    freshness,
    mismatchCount: computeMismatchCount(quote, history, freshness),
    // Correctness-only subset: is the rate we just returned wrong or stale?
    // `mismatchCount` also counts historical archive holes, which say nothing
    // about the returned quote — see computeQuoteMismatchCount.
    quoteMismatchCount: computeQuoteMismatchCount(quote, freshness),
    signals,
  }
}

/**
 * @param {Awaited<ReturnType<typeof buildFxCoverageReport>>} report
 */
export function summarizeFxCoverageReport(report) {
  return [
    `from=${report.from}`,
    `to=${report.to}`,
    `anchorDate=${report.anchorDate}`,
    `requestedDays=${report.requestedDays}`,
    `quoteResolution=${report.quote.resolutionKind}`,
    `quoteResolvedDate=${report.quote.resolvedDate}`,
    `quoteResolvedLagDays=${report.freshness.quoteResolvedLagDays}`,
    `availableDays=${report.historyCoverage.availableDays}`,
    `missingDayCount=${report.historyCoverage.missingDayCount}`,
    `archiveGapCount=${report.historyCoverage.archiveGapCount}`,
    `absentDateCount=${report.historyCoverage.absentDates.length}`,
    `archiveLatestLagDays=${report.freshness.archiveLatestLagDays}`,
    `signals=${report.signals.length > 0 ? report.signals.join(',') : 'none'}`,
  ].join(' ')
}

function collectSignals(quote, history, freshness) {
  const signals = new Set()

  if (quote.resolutionKind === 'prior_day_fallback') {
    signals.add('prior_day_fallback_used')
  }

  if (quote.resolutionKind === 'today_fallback') {
    signals.add('today_fallback_used')
  }

  if (history.coverage.missingDayCount > 0) {
    signals.add('history_range_incomplete')
  }

  if (history.coverage.archiveGapCount > 0) {
    signals.add('archive_gap_detected')
  }

  if (!quote?.resolvedDate) {
    signals.add('quote_resolved_date_missing')
  }

  if (!(typeof quote?.rate === 'number' && Number.isFinite(quote.rate) && quote.rate > 0)) {
    signals.add('quote_rate_invalid')
  }

  if (!history?.coverage?.archiveLatestDate) {
    signals.add('archive_latest_date_missing')
  }

  if (freshness.quoteResolvedLagDays === null || freshness.quoteResolvedLagDays > 0) {
    signals.add('quote_anchor_stale')
  }

  if (freshness.archiveLatestLagDays === null || freshness.archiveLatestLagDays > 0) {
    signals.add('archive_anchor_stale')
  }

  return [...signals]
}

/**
 * The paging subset of `mismatchCount`.
 *
 * A wrong or stale quote is a user-visible money bug. A hole in the historical
 * window is a data-completeness issue that does not change the rate we just
 * returned — on 2026-07-31 a single missing 2026-01 archive day made every
 * 180-day anchor report 2 mismatches, so the canary alerted every day for
 * weeks while all recent anchors were exact. A canary that is always red is a
 * canary nobody reads.
 *
 * `archiveLatestLagDays` stays in here on purpose: if the archive's newest date
 * trails the anchor (or is missing), today's rates really are stale or invalid.
 */
export function computeQuoteMismatchCount(quote, freshness) {
  let count = 0
  if (
    quote?.resolutionKind !== 'exact' ||
    (freshness.quoteResolvedLagDays !== null && freshness.quoteResolvedLagDays > 0)
  ) {
    count += 1
  }
  if (!(typeof quote?.rate === 'number' && Number.isFinite(quote.rate) && quote.rate > 0)) {
    count += 1
  }
  if (freshness.quoteResolvedLagDays === null) {
    count += 1
  }
  if (freshness.archiveLatestLagDays === null || freshness.archiveLatestLagDays > 0) {
    count += 1
  }
  return count
}

export function computeMismatchCount(quote, history, freshness) {
  let mismatchCount = history.coverage.missingDayCount + history.coverage.archiveGapCount
  if (
    quote?.resolutionKind !== 'exact' ||
    (freshness.quoteResolvedLagDays !== null && freshness.quoteResolvedLagDays > 0)
  ) {
    mismatchCount += 1
  }
  if (!(typeof quote?.rate === 'number' && Number.isFinite(quote.rate) && quote.rate > 0)) {
    mismatchCount += 1
  }
  if (freshness.quoteResolvedLagDays === null) {
    mismatchCount += 1
  }
  if (freshness.archiveLatestLagDays === null || freshness.archiveLatestLagDays > 0) {
    mismatchCount += 1
  }
  return mismatchCount
}

function buildFreshness(anchorDate, quote, history) {
  const quoteResolvedLagDays = lagDays(anchorDate, quote?.resolvedDate)
  const archiveLatestLagDays = lagDays(anchorDate, history?.coverage?.archiveLatestDate)

  return {
    quoteResolvedLagDays,
    archiveLatestLagDays,
    staleAgainstAnchor:
      quoteResolvedLagDays === null ||
      quoteResolvedLagDays > 0 ||
      archiveLatestLagDays === null ||
      archiveLatestLagDays > 0,
  }
}

function lagDays(anchorDate, candidateDate) {
  if (!candidateDate) {
    return null
  }

  const normalizedAnchorDate = normalizeISODate(anchorDate, 'anchorDate')
  const normalizedCandidateDate = normalizeISODate(candidateDate, 'candidateDate')
  if (normalizedCandidateDate >= normalizedAnchorDate) {
    return 0
  }

  const anchorTime = Date.parse(`${normalizedAnchorDate}T00:00:00Z`)
  const candidateTime = Date.parse(`${normalizedCandidateDate}T00:00:00Z`)
  return Math.round((anchorTime - candidateTime) / DAY_MS)
}

function normalizeAnchorDate(value) {
  if (!value) {
    return todayDateString()
  }
  return normalizeISODate(value, 'anchorDate')
}

function clampDays(value) {
  if (!Number.isFinite(value) || !Number.isInteger(value)) {
    throw new Error(`Invalid days: ${value}`)
  }
  return Math.min(MAX_FX_HISTORY_RANGE_DAYS, Math.max(1, value))
}

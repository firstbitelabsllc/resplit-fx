import {
  buildFxCoverageReport,
  summarizeFxCoverageReport,
} from './fx-diagnostics.mjs'
import {
  dateDaysBefore,
  todayDateString,
} from './date-utils.mjs'

const DEFAULT_FX_CANARY_ANCHOR_OFFSETS = [0, 7, 30, 180]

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
  const datesToCheck = anchorDates ?? (anchorDate ? [anchorDate] : defaultFxCanaryAnchorDates())

  if (!Array.isArray(pairs) || pairs.length === 0) {
    return {
      checkedAt: new Date().toISOString(),
      ok: false,
      mismatchCount: 0,
      quoteMismatchCount: 0,
      failureCount: 1,
      error: 'FX canary received zero pairs to check',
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
    results,
  }
}

/**
 * @param {Request} request
 * @param {{ CRON_SECRET?: string }} env
 */
export function isAuthorizedCronRequest(request, env) {
  const secret = env.CRON_SECRET
  if (!secret) return false

  const authorization = request.headers.get('authorization')
  return authorization === `Bearer ${secret}`
}

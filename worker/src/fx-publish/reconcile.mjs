// Upstream fetch and reconciliation for the Cloudflare daily FX publisher.
// Mirrors currscript.js fetchReconciledRates, buildTrustedCurrencyBaseline and
// resolveArchiveDateForPublish, reusing scripts/lib/sources.js and
// scripts/lib/snapshot-coverage.js directly. The exact-date archive fallback
// (CURRENCY_API_ALLOW_ARCHIVE_FALLBACK) is not offered: the scheduled
// workflow never enabled it, so a failed primary fetch publishes nothing.
import sources from '../../../scripts/lib/sources.js'
import snapshotCoverage from '../../../scripts/lib/snapshot-coverage.js'
import { toLowerSorted } from './build.mjs'

const {
  ER_API_URL,
  FRANKFURTER_URL,
  PRIMARY_MIN_CURRENCIES,
  SECONDARY_MIN_CURRENCIES,
  BASE_SELF_RATE_EPSILON,
  fetchErApiSnapshot,
  fetchFrankfurterSnapshot,
  buildReconciliation,
  evaluateCrossSourceAgreement,
  findMissingCurrencyCodes,
  quarantineGrossRateAnomalies,
  snapshotAgeHours
} = sources
const { snapshotCurrencyCodes } = snapshotCoverage

/**
 * Typed signal that the primary er-api snapshot parsed cleanly (valid schema,
 * EUR self-rate, full currency count) but is still dated before `publishDate`.
 * Only the daily publisher treats this as `waiting_for_upstream`; backfill and
 * any other caller keep refusing it as an error.
 */
export class UpstreamNotReadyError extends Error {
  constructor({
    publishDate,
    source,
    upstreamDate,
    upstreamLastUpdateUtc = null,
    upstreamNextUpdateUtc = null,
    upstreamAgeHours = null
  }) {
    super(`Primary FX source ${source} is dated ${upstreamDate} (waiting for ${publishDate})`)
    this.name = 'UpstreamNotReadyError'
    this.code = 'UPSTREAM_NOT_READY'
    this.publishDate = publishDate
    this.source = source
    this.upstreamDate = upstreamDate
    this.upstreamLastUpdateUtc = upstreamLastUpdateUtc
    this.upstreamNextUpdateUtc = upstreamNextUpdateUtc
    this.upstreamAgeHours = upstreamAgeHours
  }
}

function computeUpstreamAgeHours(now, primary, publishDate) {
  if (now instanceof Date && !Number.isNaN(now.getTime()) && typeof primary?.timeLastUpdateUtc === 'string') {
    const parsed = Date.parse(primary.timeLastUpdateUtc)
    if (!Number.isNaN(parsed)) {
      return Number(((now.getTime() - parsed) / 3_600_000).toFixed(2))
    }
  }
  return snapshotAgeHours(primary?.date, publishDate)
}

export function normalizeTrustedSnapshotRates(rates, { label, minimumCurrencies = PRIMARY_MIN_CURRENCIES }) {
  if (!rates || typeof rates !== 'object' || Array.isArray(rates)) {
    throw new Error(`${label} has no rates object`)
  }
  const normalized = toLowerSorted(rates)
  const rawCount = Object.keys(rates).length
  const normalizedCount = Object.keys(normalized).length
  if (normalizedCount !== rawCount) {
    throw new Error(`${label} contains invalid or duplicate currency rates`)
  }
  if (normalizedCount < minimumCurrencies) {
    throw new Error(`${label} expected at least ${minimumCurrencies} currencies, got ${normalizedCount}`)
  }
  if (!Number.isFinite(normalized.eur) || Math.abs(normalized.eur - 1) > BASE_SELF_RATE_EPSILON) {
    throw new Error(`${label} EUR self-rate must equal 1`)
  }
  return normalized
}

/** Mirrors loadPriorTrustedSnapshotFromArchive. */
export function loadPriorTrustedSnapshot({ archive, publishDate }) {
  const priorDates = archive.listDates().filter((date) => date < publishDate)
  const date = priorDates[priorDates.length - 1]
  if (!date) return null
  const record = archive.loadRecord(date)
  if (!record || Object.keys(record.rates).length === 0) {
    throw new Error(`Latest prior trusted FX snapshot ${date} is missing or invalid`)
  }
  const rates = normalizeTrustedSnapshotRates(record.rates, {
    label: `Latest prior trusted FX snapshot ${date}`
  })
  return { date, rates, coverage: record.coverage }
}

/**
 * The GitHub publisher read a same-day snapshot from git HEAD. Here the
 * equivalent trusted boundary is a same-day record already present in the
 * published archive (a rerun after production went live). Absent otherwise.
 */
export function loadSameDayPublishedSnapshot({ archive, publishDate }) {
  const record = archive.loadRecord(publishDate)
  if (!record) return null
  const rates = normalizeTrustedSnapshotRates(record.rates, {
    label: `Published same-day FX snapshot ${publishDate}`
  })
  return { date: publishDate, rates }
}

export function buildTrustedCurrencyBaseline({ publishDate, priorSnapshot, sameDayCommittedSnapshot }) {
  const baselineSources = []
  if (priorSnapshot) {
    if (!(priorSnapshot.date < publishDate)) {
      throw new Error(`Prior trusted FX snapshot ${priorSnapshot.date} is not before ${publishDate}`)
    }
    const rates = normalizeTrustedSnapshotRates(priorSnapshot.rates, {
      label: `Prior trusted FX snapshot ${priorSnapshot.date}`
    })
    baselineSources.push({
      kind: 'latest_prior_archive',
      date: priorSnapshot.date,
      currencyCodes: snapshotCurrencyCodes({ rates, coverage: priorSnapshot.coverage })
    })
  }
  if (sameDayCommittedSnapshot) {
    if (sameDayCommittedSnapshot.date !== publishDate) {
      throw new Error(`Committed same-day FX snapshot ${sameDayCommittedSnapshot.date} does not match ${publishDate}`)
    }
    const rates = normalizeTrustedSnapshotRates(sameDayCommittedSnapshot.rates, {
      label: `Committed same-day FX snapshot ${publishDate}`
    })
    baselineSources.push({
      kind: 'same_day_committed_archive',
      date: publishDate,
      currencyCodes: Object.keys(rates).sort()
    })
  }
  const currencyCodes = [...new Set(baselineSources.flatMap((source) => source.currencyCodes))]
    .sort((left, right) => left.localeCompare(right))
  return { sources: baselineSources, currencyCodes }
}

export const DEFAULT_UPSTREAM_FETCH_TIMEOUT_MS = 30_000
export const MAX_CONSECUTIVE_QUARANTINE_DAYS = 2

export function createFetchJson(fetchImpl, { defaultTimeoutMs = DEFAULT_UPSTREAM_FETCH_TIMEOUT_MS } = {}) {
  return async function fetchJSON(url, timeoutMs = defaultTimeoutMs) {
    const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : defaultTimeoutMs
    let response
    try {
      response = await fetchImpl(url, { signal: AbortSignal.timeout(effectiveTimeoutMs) })
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        const timeoutError = new Error(`${url} timed out after ${effectiveTimeoutMs}ms`)
        timeoutError.code = 'FETCH_TIMEOUT'
        throw timeoutError
      }
      throw error
    }
    if (!response.ok) {
      const error = new Error(`${url} returned HTTP ${response.status}`)
      error.status = response.status
      throw error
    }
    return response.json()
  }
}

/** Mirrors currscript.js fetchReconciledRates with the archive fallback disabled. */
export async function fetchReconciledRates({
  publishDate,
  now = null,
  archive,
  fetchJson,
  capture,
  warn = () => {},
  log = () => {},
  priorQuarantinedStreaks = null,
  onMetadata = () => {}
}) {
  const priorTrustedSnapshot = loadPriorTrustedSnapshot({ archive, publishDate })
  const sameDayCommittedSnapshot = loadSameDayPublishedSnapshot({ archive, publishDate })
  const trustedCurrencyBaseline = buildTrustedCurrencyBaseline({
    publishDate,
    priorSnapshot: priorTrustedSnapshot,
    sameDayCommittedSnapshot
  })

  let primary = null
  let primaryError = null
  try {
    primary = await fetchErApiSnapshot({ fetchJson })
  } catch (error) {
    primaryError = error
    await capture({
      signal: 'upstream_fetch_failure',
      error,
      context: { workflow: 'daily_publish', source_url: ER_API_URL }
    })
  }

  if (primary) {
    const upstreamAgeHours = computeUpstreamAgeHours(now, primary, publishDate)
    onMetadata({
      upstreamDate: primary.date,
      upstreamLastUpdateUtc: primary.timeLastUpdateUtc ?? null,
      upstreamNextUpdateUtc: primary.timeNextUpdateUtc ?? null,
      upstreamAgeHours
    })
    if (primary.date < publishDate) {
      // Only a genuinely valid prior table may enter `waiting_for_upstream`.
      // Missing trusted currencies (e.g. USD) or a comparable same-day >5%
      // disagreement against Frankfurter must still fail hard.
      const requiredCodes = [...new Set([...trustedCurrencyBaseline.currencyCodes, 'usd'])].sort()
      const baselineRates = Object.fromEntries(requiredCodes.map((code) => [code, 1]))
      const missingCodes = findMissingCurrencyCodes(primary.rates, baselineRates)
      if (missingCodes.length > 0) {
        const baselineDates = trustedCurrencyBaseline.sources.map((source) => source.date)
        const error = new Error(
          `Primary FX source ${primary.source} (${primary.date}) missing ${missingCodes.length} trusted ${missingCodes.length === 1 ? 'currency' : 'currencies'} vs baseline ${baselineDates.join(' + ') || 'required'}: ${missingCodes.slice(0, 12).join(', ')}`
        )
        await capture({
          signal: 'fx_currency_set_regression',
          error,
          context: {
            workflow: 'daily_publish',
            published_source: primary.source,
            upstream_date: primary.date,
            trusted_baseline_dates: baselineDates,
            missing_currency_count: missingCodes.length,
            missing_currency_sample: missingCodes.slice(0, 12)
          }
        })
        throw error
      }

      let priorSecondary = null
      try {
        priorSecondary = await fetchFrankfurterSnapshot({ fetchJson })
      } catch {
        priorSecondary = null
      }
      if (priorSecondary) {
        onMetadata({ secondaryDate: priorSecondary.date })
        if (priorSecondary.date === primary.date) {
          const priorRec = buildReconciliation({ primary, secondary: priorSecondary, publishDate: primary.date })
          if (priorRec.reconciliation.agreement && priorRec.reconciliation.agreement.intersectionCount >= SECONDARY_MIN_CURRENCIES) {
            const { refusals } = evaluateCrossSourceAgreement(priorRec.reconciliation.agreement)
            if (refusals.length > 0) {
              const error = new Error(
                `cross-source disagreement >5% between er-api and Frankfurter on ${primary.date}: ${refusals.map((entry) => entry.code).join(', ')}`
              )
              await capture({
                signal: 'fx_cross_source_disagreement',
                error,
                context: { workflow: 'daily_publish', upstream_date: primary.date, refusals }
              })
              throw error
            }
          }
        }
      }

      throw new UpstreamNotReadyError({
        publishDate,
        source: primary.source,
        upstreamDate: primary.date,
        upstreamLastUpdateUtc: primary.timeLastUpdateUtc ?? null,
        upstreamNextUpdateUtc: primary.timeNextUpdateUtc ?? null,
        upstreamAgeHours
      })
    }
  }

  let quarantinedAnomalies = []
  const quarantinedStreaks = {}
  if (primary && priorTrustedSnapshot) {
    const anomalyResult = quarantineGrossRateAnomalies({
      candidateRates: primary.rates,
      priorTrustedSnapshot
    })
    primary = { ...primary, rates: anomalyResult.rates }
    const priorStreaks =
      priorQuarantinedStreaks ||
      priorTrustedSnapshot.quarantinedStreaks ||
      priorTrustedSnapshot.coverage?.quarantinedStreaks ||
      {}
    quarantinedAnomalies = anomalyResult.quarantinedAnomalies
    const escalated = []
    for (const entry of quarantinedAnomalies) {
      const priorDays = Number.isInteger(priorStreaks[entry.code]) && priorStreaks[entry.code] > 0
        ? priorStreaks[entry.code]
        : 0
      const consecutiveDays = priorDays + 1
      quarantinedStreaks[entry.code] = consecutiveDays
      if (consecutiveDays >= MAX_CONSECUTIVE_QUARANTINE_DAYS) {
        escalated.push({ ...entry, consecutiveDays })
      }
    }
    if (quarantinedAnomalies.length > 0) {
      const detail = quarantinedAnomalies
        .map((entry) => `${entry.code} ${entry.rejectedUpstreamRate}->${entry.priorRate} (${entry.ratio.toFixed(4)}x, day ${quarantinedStreaks[entry.code]})`)
        .join(', ')
      if (escalated.length > 0) {
        const error = new Error(
          `fx_rate_quarantine_escalated: ${escalated.map((entry) => `${entry.code} (day ${entry.consecutiveDays})`).join(', ')} quarantined for >=${MAX_CONSECUTIVE_QUARANTINE_DAYS} consecutive days; refusing silent carry-forward (${detail})`
        )
        error.code = 'FX_QUARANTINE_ESCALATED'
        await capture({
          signal: 'fx_rate_quarantine_escalated',
          level: 'error',
          error,
          context: {
            workflow: 'daily_publish',
            prior_date: priorTrustedSnapshot.date,
            max_consecutive_quarantine_days: MAX_CONSECUTIVE_QUARANTINE_DAYS,
            escalated_anomalies: escalated,
            quarantined_anomalies: quarantinedAnomalies
          }
        })
        throw error
      }
      const message = `fx_rate_anomaly_quarantined: ${detail}`
      warn(message)
      try {
        await capture({
          signal: 'fx_rate_anomaly_quarantined',
          level: 'warn',
          message,
          context: {
            workflow: 'daily_publish',
            prior_date: priorTrustedSnapshot.date,
            quarantined_anomalies: quarantinedAnomalies
          }
        })
      } catch (error) {
        warn(`fx_rate_anomaly_quarantined monitoring failed: ${error.message}`)
      }
    }
  }

  let secondary = null
  try {
    secondary = await fetchFrankfurterSnapshot({ fetchJson })
    if (secondary) {
      onMetadata({ secondaryDate: secondary.date })
    }
  } catch (error) {
    warn(`Frankfurter cross-check source unavailable: ${error.message}`)
    await capture({
      signal: 'fx_secondary_source_unavailable',
      error,
      context: { workflow: 'daily_publish', source_url: FRANKFURTER_URL }
    })
  }

  const { rates, reconciliation } = buildReconciliation({ primary, secondary, publishDate })
  reconciliation.trustedCurrencyBaseline = trustedCurrencyBaseline
  reconciliation.quarantinedAnomalies = quarantinedAnomalies
  reconciliation.quarantinedStreaks = quarantinedStreaks
  if (!rates || Object.keys(rates).length === 0) {
    throw new Error(
      `Primary FX source unavailable and no exact-date archive fallback is enabled; refusing partial-currency publish${
        primaryError?.message ? `: ${primaryError.message}` : ''
      }`
    )
  }

  if (reconciliation.stale) {
    throw new Error(`Primary FX source ${reconciliation.publishedSource} is stale; refusing publish`)
  }

  const baselineRates = Object.fromEntries(trustedCurrencyBaseline.currencyCodes.map((code) => [code, 1]))
  const missingCodes = findMissingCurrencyCodes(rates, baselineRates)
  if (missingCodes.length > 0) {
    const baselineDates = trustedCurrencyBaseline.sources.map((source) => source.date)
    const error = new Error(
      `Primary FX source ${reconciliation.publishedSource} missing ${missingCodes.length} trusted ${missingCodes.length === 1 ? 'currency' : 'currencies'} vs baseline ${baselineDates.join(' + ')}: ${missingCodes.slice(0, 12).join(', ')}`
    )
    await capture({
      signal: 'fx_currency_set_regression',
      error,
      context: {
        workflow: 'daily_publish',
        published_source: reconciliation.publishedSource,
        trusted_baseline_dates: baselineDates,
        missing_currency_count: missingCodes.length,
        missing_currency_sample: missingCodes.slice(0, 12)
      }
    })
    throw error
  }

  const secondaryState = reconciliation.sources.find((source) => source.source === 'frankfurter')
  if (secondaryState && !secondaryState.fresh) {
    const error = new Error(
      `Frankfurter cross-check source is stale (${secondaryState.date}, age=${secondaryState.ageHours}h)`
    )
    warn(error.message)
    await capture({
      signal: 'fx_secondary_source_stale',
      error,
      context: { workflow: 'daily_publish', source_url: FRANKFURTER_URL }
    })
  }

  if (reconciliation.agreement && reconciliation.agreement.intersectionCount < SECONDARY_MIN_CURRENCIES) {
    const error = new Error(
      `Frankfurter cross-check intersection is incomplete (${reconciliation.agreement.intersectionCount}/${SECONDARY_MIN_CURRENCIES})`
    )
    warn(error.message)
    await capture({
      signal: 'fx_secondary_source_incomplete_intersection',
      error,
      context: { workflow: 'daily_publish', source_url: FRANKFURTER_URL }
    })
    reconciliation.agreement = null
  }

  if (reconciliation.agreement) {
    const { warns, refusals } = evaluateCrossSourceAgreement(reconciliation.agreement)
    if (warns.length > 0) {
      warn(
        `cross-source: ${warns.length} intersection currency(ies) diverge beyond the warn band: ${warns
          .slice(0, 8)
          .map((entry) => `${entry.code} ${(entry.relDiff * 100).toFixed(2)}%`)
          .join(', ')}`
      )
    }
    if (refusals.length > 0) {
      const error = new Error(
        `cross-source disagreement >5% between er-api and Frankfurter: ${refusals.map((entry) => entry.code).join(', ')}`
      )
      await capture({
        signal: 'fx_cross_source_disagreement',
        error,
        context: { workflow: 'daily_publish', refusals }
      })
      throw error
    }
  }

  const summary = reconciliation.agreement
    ? `intersection=${reconciliation.agreement.intersectionCount} maxDrift=${(reconciliation.agreement.maxRelDiff * 100).toFixed(3)}% secondaryLagged=${reconciliation.agreement.secondaryLagged}`
    : 'single-source (no cross-check)'
  log(`Sources: published=${reconciliation.publishedSource} stale=${reconciliation.stale} ${summary}`)

  return { rates, reconciliation, sameDayCommittedSnapshot }
}

export function resolveArchiveDateForPublish({ publishDate, reconciliation }) {
  const sourceDate = reconciliation?.publishedDate
  if (sourceDate !== publishDate) {
    throw new Error(
      `Primary FX source date ${sourceDate || 'missing'} does not match publish date ${publishDate}; refusing to relabel rates`
    )
  }
  return sourceDate
}

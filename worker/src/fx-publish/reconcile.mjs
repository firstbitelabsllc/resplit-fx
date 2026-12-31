// Upstream fetch and reconciliation for the Cloudflare daily FX publisher.
// Reuses scripts/lib/sources.js and scripts/lib/snapshot-coverage.js directly.
// Frankfurter v2 blended rates are the sole authoritative published source.
// A failed or stale primary fetch publishes nothing (no quiet fallback to er-api).
import sources from '../../../scripts/lib/sources.js'
import snapshotCoverage from '../../../scripts/lib/snapshot-coverage.js'
import { MAX_FX_JSON_BYTES } from '../fx-store.mjs'

const toLowerSorted = sources.normalizeRates

const {
  APP_PICKER_CURRENCIES,
  FRANKFURTER_SOURCE_ID,
  ER_API_URL,
  FRANKFURTER_URL,
  PRIMARY_MIN_CURRENCIES,
  PRIMARY_STALE_REFUSE_AGE_HOURS,
  SECONDARY_MIN_CURRENCIES,
  BASE_SELF_RATE_EPSILON,
  MAX_QUARANTINED_ANOMALIES,
  PROTECTED_CORE_CURRENCIES,
  REFUSE_TOLERANCE,
  fetchErApiSnapshot,
  fetchFrankfurterSnapshot,
  buildReconciliation,
  evaluateCrossSourceAgreement,
  findMissingCurrencyCodes,
  isSecondaryFresh,
  quarantineGrossRateAnomalies,
  quarantineWithheldCodes,
  relativeDifference,
  snapshotAgeHours
} = sources
const { snapshotCurrencyCodes } = snapshotCoverage

/**
 * Typed signal that the primary Frankfurter v2 snapshot parsed cleanly (valid
 * blended schema, EUR=1, all 47 picker currencies) but at least one required
 * currency is still dated before `publishDate` (e.g. before today's release or
 * weekend/holiday lag). Never relabels rates to `publishDate`. Only the daily
 * publisher treats this as `waiting_for_upstream`; backfill refuses it.
 */
export class UpstreamNotReadyError extends Error {
  constructor({
    publishDate,
    source,
    upstreamDate,
    upstreamLastUpdateUtc = null,
    upstreamNextUpdateUtc = null,
    upstreamAgeHours = null,
    laggedCurrencies = []
  }) {
    const laggedNote = Array.isArray(laggedCurrencies) && laggedCurrencies.length > 0
      ? ` (lagged: ${laggedCurrencies.join(', ')})`
      : ''
    super(`Primary FX source ${source} is dated ${upstreamDate} (waiting for ${publishDate})${laggedNote}`)
    this.name = 'UpstreamNotReadyError'
    this.code = 'UPSTREAM_NOT_READY'
    this.publishDate = publishDate
    this.source = source
    this.upstreamDate = upstreamDate
    this.upstreamLastUpdateUtc = upstreamLastUpdateUtc
    this.upstreamNextUpdateUtc = upstreamNextUpdateUtc
    this.upstreamAgeHours = upstreamAgeHours
    this.laggedCurrencies = laggedCurrencies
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

/** Loads the latest archived day before `publishDate`. */
export function loadPriorTrustedSnapshot({ archive, publishDate, publishedSource = null }) {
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
  return {
    date,
    rates,
    coverage: record.coverage,
    publishedSource: publishedSource ?? record.publishedSource ?? null
  }
}

/**
 * Loads an already-committed same-day record from the archive (a rerun after
 * production went live). Absent otherwise.
 */
export function loadSameDayPublishedSnapshot({ archive, publishDate, publishedSource = null }) {
  const record = archive.loadRecord(publishDate)
  if (!record) return null
  const rates = normalizeTrustedSnapshotRates(record.rates, {
    label: `Published same-day FX snapshot ${publishDate}`
  })
  return {
    date: publishDate,
    rates,
    publishedSource: publishedSource ?? record.publishedSource ?? null
  }
}

export function buildTrustedCurrencyBaseline({
  publishDate,
  priorSnapshot,
  sameDayCommittedSnapshot,
  primarySource = FRANKFURTER_SOURCE_ID
}) {
  const baselineSources = []
  const pickerSet = new Set(APP_PICKER_CURRENCIES)
  if (priorSnapshot) {
    if (!(priorSnapshot.date < publishDate)) {
      throw new Error(`Prior trusted FX snapshot ${priorSnapshot.date} is not before ${publishDate}`)
    }
    const rates = normalizeTrustedSnapshotRates(priorSnapshot.rates, {
      label: `Prior trusted FX snapshot ${priorSnapshot.date}`
    })
    const allPriorCodes = snapshotCurrencyCodes({ rates, coverage: priorSnapshot.coverage })
    // Across a source switch (e.g. legacy 164-currency er-api archive ->
    // 47-currency Frankfurter v2), enforce full 47-currency picker continuity
    // without blocking on legacy er-api-only codes. Once on the same source,
    // enforce the prior snapshot's full currency set.
    const sameSource = priorSnapshot.publishedSource === primarySource
    const currencyCodes = sameSource
      ? allPriorCodes
      : allPriorCodes.filter((code) => pickerSet.has(code))
    baselineSources.push({
      kind: 'latest_prior_archive',
      date: priorSnapshot.date,
      currencyCodes
    })
  }
  if (sameDayCommittedSnapshot) {
    if (sameDayCommittedSnapshot.date !== publishDate) {
      throw new Error(`Committed same-day FX snapshot ${sameDayCommittedSnapshot.date} does not match ${publishDate}`)
    }
    const rates = normalizeTrustedSnapshotRates(sameDayCommittedSnapshot.rates, {
      label: `Committed same-day FX snapshot ${publishDate}`
    })
    const allSameDayCodes = Object.keys(rates).sort()
    const sameSource = sameDayCommittedSnapshot.publishedSource === primarySource
    const currencyCodes = sameSource
      ? allSameDayCodes
      : allSameDayCodes.filter((code) => pickerSet.has(code))
    baselineSources.push({
      kind: 'same_day_committed_archive',
      date: publishDate,
      currencyCodes
    })
  }
  const currencyCodes = [...new Set([
    ...APP_PICKER_CURRENCIES,
    ...baselineSources.flatMap((source) => source.currencyCodes)
  ])].sort((left, right) => left.localeCompare(right))
  return { sources: baselineSources, currencyCodes }
}

export const DEFAULT_UPSTREAM_FETCH_TIMEOUT_MS = 30_000
export const MAX_CONSECUTIVE_QUARANTINE_DAYS = 2

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

export function createFetchJson(
  fetchImpl,
  {
    defaultTimeoutMs = DEFAULT_UPSTREAM_FETCH_TIMEOUT_MS,
    maxBytes = MAX_FX_JSON_BYTES,
  } = {}
) {
  const effectiveMaxBytes = Number.isSafeInteger(maxBytes) && maxBytes > 0
    ? maxBytes
    : MAX_FX_JSON_BYTES

  return async function fetchJSON(url, timeoutMs = defaultTimeoutMs) {
    const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs
      : defaultTimeoutMs
    try {
      const response = await fetchImpl(url, { signal: AbortSignal.timeout(effectiveTimeoutMs) })
      if (!response.ok) {
        const error = new Error(`${url} returned HTTP ${response.status}`)
        error.status = response.status
        throw error
      }

      const contentLength = response.headers?.get?.('content-length')
      if (contentLength !== null && contentLength !== undefined) {
        const trimmedLength = String(contentLength).trim()
        if (/^\d+$/.test(trimmedLength) && BigInt(trimmedLength) > BigInt(effectiveMaxBytes)) {
          throw new Error(`Fetch payload too large: ${trimmedLength} bytes > ${effectiveMaxBytes} (${url})`)
        }
      }

      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader()
        const chunks = []
        let total = 0
        try {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            const chunk = value instanceof Uint8Array
              ? value
              : new Uint8Array(value.buffer ?? value, value.byteOffset ?? 0, value.byteLength)
            total += chunk.byteLength
            if (total > effectiveMaxBytes) {
              try {
                await reader.cancel('fx_payload_too_large')
              } catch {
                // Best-effort transport cancellation; still reject deterministically.
              }
              throw new Error(`Fetch payload too large: ${total} bytes > ${effectiveMaxBytes} (${url})`)
            }
            chunks.push(chunk)
          }
        } finally {
          reader.releaseLock()
        }
        const bytes = new Uint8Array(total)
        let offset = 0
        for (const chunk of chunks) {
          bytes.set(chunk, offset)
          offset += chunk.byteLength
        }
        return JSON.parse(textDecoder.decode(bytes))
      }

      if (typeof response.text === 'function') {
        const text = await response.text()
        const byteLength = textEncoder.encode(text).byteLength
        if (byteLength > effectiveMaxBytes) {
          throw new Error(`Fetch payload too large: ${byteLength} bytes > ${effectiveMaxBytes} (${url})`)
        }
        return JSON.parse(text)
      }

      return await response.json()
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
        const timeoutError = new Error(`${url} timed out after ${effectiveTimeoutMs}ms`)
        timeoutError.code = 'FETCH_TIMEOUT'
        throw timeoutError
      }
      throw error
    }
  }
}

/** The newest archived rate for `code` before `beforeDate`, or null. */
function latestArchivedRate({ archive, beforeDate, code }) {
  const dates = archive.listDates().filter((date) => date < beforeDate)
  for (let index = dates.length - 1; index >= 0; index -= 1) {
    const rate = archive.loadRecord(dates[index])?.rates?.[code]
    if (Number.isFinite(rate) && rate > 0) return { date: dates[index], rate }
  }
  return null
}

/**
 * Known currencies the prior day already left out. The manifest's list is
 * always read with the archive, so a day count that is unreadable or was never
 * passed cannot make a left-out currency disappear without an alert. Each
 * counts as one day, so it stays out. A currency with no earlier archived rate
 * is new since then, not left out.
 */
function withheldOnPriorDay({ knownCurrencies, prior, archive }) {
  const accounted = new Set(snapshotCurrencyCodes(prior))
  return Object.fromEntries(knownCurrencies
    .filter((code) => !accounted.has(code) && latestArchivedRate({ archive, beforeDate: prior.date, code }))
    .map((code) => [code, 1]))
}

/**
 * One bad minor currency must not stop the rest, and its old rate must not be
 * repeated. The first day of a >2x move carries the prior rate, recorded and
 * warned. From the second day the currency is left out. It returns when the
 * upstream is back within 2x of its last archived rate, or when a fresh second
 * source agrees with the new level within REFUSE_TOLERANCE.
 *
 * `priorStreaks` null means the day count could not be read, so nothing is
 * carried. A currency absent from the prior day is judged against its last
 * archived rate; otherwise a bad value would return as a new currency.
 */
function quarantineRates({ rates: candidateRates, secondary, publishDate, archive, prior, priorStreaks, knownCurrencies }) {
  const streaks = { ...withheldOnPriorDay({ knownCurrencies, prior, archive }), ...priorStreaks }
  const secondaryRates = secondary && isSecondaryFresh(secondary.date, publishDate) ? secondary.rates : {}
  const secondaryDiff = (code, rate) => Object.hasOwn(secondaryRates, code)
    ? relativeDifference(rate, secondaryRates[code])
    : null

  const referenceRates = { ...prior.rates }
  const referenceDates = {}
  const unjudged = []
  for (const code of new Set([...Object.keys(candidateRates), ...Object.keys(streaks)])) {
    const rate = candidateRates[code]
    const inPrior = Object.hasOwn(prior.rates, code)
    if (rate !== undefined && inPrior) continue
    const agreed = rate === undefined ? null : secondaryDiff(code, rate)
    if (agreed !== null && agreed <= REFUSE_TOLERANCE) continue
    const last = inPrior
      ? { date: prior.date, rate: prior.rates[code] }
      : latestArchivedRate({ archive, beforeDate: publishDate, code })
    if (rate !== undefined && last) {
      referenceRates[code] = last.rate
      referenceDates[code] = last.date
    } else if (Object.hasOwn(streaks, code) && !PROTECTED_CORE_CURRENCIES.has(code)) {
      // Still quarantined, but the upstream dropped it or its last rate has expired.
      unjudged.push({
        code,
        priorDate: last?.date ?? null,
        priorRate: last?.rate ?? null,
        rejectedUpstreamRate: rate ?? null,
        ratio: null
      })
    }
  }

  const { rates, gross, refused, quarantinedAnomalies } = quarantineGrossRateAnomalies({
    candidateRates,
    priorTrustedSnapshot: { date: prior.date, rates: referenceRates }
  })
  // Package validation refuses gross moves against the prior day. It cannot see
  // a currency the prior day lacks, so those are refused here.
  const unseenByValidation = unjudged.length > 0 || gross.some((entry) => Object.hasOwn(referenceDates, entry.code))
  if (unseenByValidation && (refused || gross.length + unjudged.length > MAX_QUARANTINED_ANOMALIES)) {
    const codes = [...gross, ...unjudged].map((entry) => entry.code).sort()
    const error = new Error(
      `fx_rate_quarantine_refused: ${codes.join(', ')} failed together; at most ${MAX_QUARANTINED_ANOMALIES} minor currencies and no major one may be quarantined, refusing publish`
    )
    error.code = 'FX_QUARANTINE_REFUSED'
    throw error
  }

  const anomalies = [
    ...quarantinedAnomalies.map((entry) => ({ ...entry, priorDate: referenceDates[entry.code] ?? entry.priorDate })),
    ...unjudged
  ]
  const nextStreaks = {}
  const carried = []
  const withheld = []
  for (const entry of anomalies) {
    const priorDays = streaks[entry.code] ?? (priorStreaks === null ? 1 : 0)
    const days = priorDays + 1
    nextStreaks[entry.code] = days
    const carriedDiff = secondaryDiff(entry.code, entry.priorRate)
    const carry = days < MAX_CONSECUTIVE_QUARANTINE_DAYS &&
      Object.hasOwn(prior.rates, entry.code) &&
      !(carriedDiff !== null && carriedDiff > REFUSE_TOLERANCE)
    if (!carry) delete rates[entry.code]
    ;(carry ? carried : withheld).push(entry)
  }
  return { rates, anomalies, streaks: nextStreaks, carried, withheld }
}

/** Fetches and validates Frankfurter v2 blended rates (no quiet er-api fallback). */
export async function fetchReconciledRates({
  publishDate,
  now = null,
  archive,
  fetchJson,
  capture,
  warn = () => {},
  log = () => {},
  priorQuarantinedStreaks = {},
  priorPublishedSource = null,
  sameDayPublishedSource = null,
  // `supportedCurrencies` from the published manifest.
  knownCurrencies = [],
  enablePrivateErApiCheck = false,
  onMetadata = () => {}
}) {
  const priorTrustedSnapshot = loadPriorTrustedSnapshot({
    archive,
    publishDate,
    publishedSource: priorPublishedSource
  })
  const sameDayCommittedSnapshot = loadSameDayPublishedSnapshot({
    archive,
    publishDate,
    publishedSource: sameDayPublishedSource
  })
  const trustedCurrencyBaseline = buildTrustedCurrencyBaseline({
    publishDate,
    priorSnapshot: priorTrustedSnapshot,
    sameDayCommittedSnapshot,
    primarySource: FRANKFURTER_SOURCE_ID
  })

  let primary = null
  let primaryError = null
  try {
    primary = await fetchFrankfurterSnapshot({ fetchJson })
  } catch (error) {
    primaryError = error
    await capture({
      signal: 'upstream_fetch_failure',
      error,
      context: { workflow: 'daily_publish', source_url: FRANKFURTER_URL }
    })
  }

  if (primary) {
    const upstreamAgeHours = computeUpstreamAgeHours(now, primary, publishDate)
    onMetadata({
      upstreamDate: primary.date,
      upstreamLastUpdateUtc: primary.timeLastUpdateUtc ?? null,
      upstreamNextUpdateUtc: primary.timeNextUpdateUtc ?? null,
      upstreamAgeHours,
      laggedCurrencies: primary.laggedCurrencies ?? []
    })

    // Reject future-dated upstream responses immediately (never relabel).
    if (primary.date > publishDate || (primary.maxUpstreamDate && primary.maxUpstreamDate > publishDate)) {
      const futureDate = primary.maxUpstreamDate > publishDate ? primary.maxUpstreamDate : primary.date
      const error = new Error(
        `Primary FX source ${primary.source} returned future date ${futureDate} ahead of ${publishDate}; refusing publish`
      )
      await capture({
        signal: 'fx_primary_source_future_date',
        error,
        context: {
          workflow: 'daily_publish',
          published_source: primary.source,
          upstream_date: futureDate,
          publish_date: publishDate
        }
      })
      throw error
    }

    if (primary.date < publishDate) {
      // Only a genuinely valid recent prior table (<=96h) may enter
      // `waiting_for_upstream`. Missing trusted currencies, a >96h stale
      // upstream, or a private cross-check >5% disagreement must fail hard.
      const requiredCodes = [...new Set([...trustedCurrencyBaseline.currencyCodes, ...APP_PICKER_CURRENCIES])].sort()
      const baselineRates = Object.fromEntries(requiredCodes.map((code) => [code, 1]))
      const missingCodes = findMissingCurrencyCodes(primary.rates, baselineRates)
        .filter((code) => PROTECTED_CORE_CURRENCIES.has(code) || !Object.hasOwn(priorQuarantinedStreaks ?? {}, code))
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

      if (upstreamAgeHours !== null && upstreamAgeHours > PRIMARY_STALE_REFUSE_AGE_HOURS) {
        const error = new Error(
          `Primary FX source ${primary.source} is stale (${primary.date}, age=${upstreamAgeHours}h > ${PRIMARY_STALE_REFUSE_AGE_HOURS}h); refusing publish`
        )
        await capture({
          signal: 'fx_primary_source_stale',
          error,
          context: {
            workflow: 'daily_publish',
            published_source: primary.source,
            upstream_date: primary.date,
            upstream_age_hours: upstreamAgeHours
          }
        })
        throw error
      }

      if (enablePrivateErApiCheck) {
        let priorPrivateCheck = null
        try {
          priorPrivateCheck = await fetchErApiSnapshot({ fetchJson })
        } catch {
          priorPrivateCheck = null
        }
        if (priorPrivateCheck) {
          onMetadata({ secondaryDate: priorPrivateCheck.date })
          if (priorPrivateCheck.date === primary.date) {
            const priorRec = buildReconciliation({ primary, secondary: priorPrivateCheck, publishDate: primary.date })
            if (priorRec.reconciliation.privateComparison && priorRec.reconciliation.privateComparison.intersectionCount >= SECONDARY_MIN_CURRENCIES) {
              const { refusals } = evaluateCrossSourceAgreement(priorRec.reconciliation.privateComparison)
              if (refusals.length > 0) {
                const error = new Error(
                  `private cross-source disagreement >5% between Frankfurter v2 and er-api on ${primary.date}: ${refusals.map((entry) => entry.code).join(', ')}`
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
      }

      throw new UpstreamNotReadyError({
        publishDate,
        source: primary.source,
        upstreamDate: primary.date,
        upstreamLastUpdateUtc: primary.timeLastUpdateUtc ?? null,
        upstreamNextUpdateUtc: primary.timeNextUpdateUtc ?? null,
        upstreamAgeHours,
        laggedCurrencies: primary.laggedCurrencies ?? []
      })
    }
  }

  // Optional private transition comparison against er-api. Values from er-api
  // are NEVER published and NEVER used as a fallback if Frankfurter v2 fails.
  let privateErApi = null
  if (primary && enablePrivateErApiCheck) {
    try {
      privateErApi = await fetchErApiSnapshot({ fetchJson })
      if (privateErApi) {
        onMetadata({ secondaryDate: privateErApi.date })
      }
    } catch (error) {
      warn(`Private er-api transition comparison unavailable: ${error.message}`)
      await capture({
        signal: 'fx_secondary_source_unavailable',
        error,
        context: { workflow: 'daily_publish', source_url: ER_API_URL }
      })
    }
  }

  let quarantinedAnomalies = []
  let quarantinedStreaks = {}
  if (primary && priorTrustedSnapshot) {
    let quarantine
    try {
      quarantine = quarantineRates({
        rates: primary.rates,
        secondary: privateErApi,
        publishDate,
        archive,
        prior: priorTrustedSnapshot,
        priorStreaks: priorQuarantinedStreaks,
        knownCurrencies
      })
    } catch (error) {
      if (error.code === 'FX_QUARANTINE_REFUSED') {
        await capture({
          signal: 'fx_rate_quarantine_escalated',
          level: 'error',
          error,
          context: { workflow: 'daily_publish', prior_date: priorTrustedSnapshot.date }
        })
      }
      throw error
    }
    primary = { ...primary, rates: quarantine.rates }
    quarantinedAnomalies = quarantine.anomalies
    quarantinedStreaks = quarantine.streaks
    const describe = (entries) => entries
      .map((entry) => `${entry.code} (day ${quarantinedStreaks[entry.code]}) upstream ${entry.rejectedUpstreamRate ?? 'missing'} vs ${entry.priorRate ?? 'no archived rate'}${entry.ratio === null ? '' : ` (${entry.ratio.toFixed(4)}x)`}`)
      .join(', ')
    const alert = async (issue) => {
      warn(issue.message)
      try {
        await capture(issue)
      } catch (error) {
        warn(`${issue.signal} monitoring failed: ${error.message}`)
      }
    }
    if (quarantine.carried.length > 0) {
      await alert({
        signal: 'fx_rate_anomaly_quarantined',
        level: 'warn',
        message: `fx_rate_anomaly_quarantined: ${describe(quarantine.carried)}`,
        context: {
          workflow: 'daily_publish',
          prior_date: priorTrustedSnapshot.date,
          quarantined_anomalies: quarantine.carried
        }
      })
    }
    // Sent on every day the currency stays out, not only the first.
    if (quarantine.withheld.length > 0) {
      const message = `fx_rate_quarantine_escalated: published without ${describe(quarantine.withheld)}; refusing silent carry-forward`
      await alert({
        signal: 'fx_rate_quarantine_escalated',
        level: 'error',
        message,
        error: new Error(message),
        context: {
          workflow: 'daily_publish',
          prior_date: priorTrustedSnapshot.date,
          withheld_currencies: quarantine.withheld.map((entry) => entry.code),
          quarantined_anomalies: quarantine.withheld
        }
      })
    }
  }

  const { rates, reconciliation } = buildReconciliation({ primary, secondary: privateErApi, publishDate })
  reconciliation.trustedCurrencyBaseline = trustedCurrencyBaseline
  reconciliation.quarantinedAnomalies = quarantinedAnomalies
  reconciliation.quarantinedStreaks = quarantinedStreaks
  if (!rates || Object.keys(rates).length === 0) {
    throw new Error(
      `Primary FX source Frankfurter v2 unavailable and no fallback to er-api or archive is enabled; refusing publish${
        primaryError?.message ? `: ${primaryError.message}` : ''
      }`
    )
  }

  if (reconciliation.stale) {
    throw new Error(`Primary FX source ${reconciliation.publishedSource} is stale; refusing publish`)
  }

  const baselineRates = Object.fromEntries(trustedCurrencyBaseline.currencyCodes.map((code) => [code, 1]))
  const withheldCodes = quarantineWithheldCodes({ rates, quarantinedStreaks })
  const missingCodes = findMissingCurrencyCodes(rates, baselineRates).filter((code) => !withheldCodes.includes(code))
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

  if (enablePrivateErApiCheck && privateErApi) {
    const privateAgeHours = snapshotAgeHours(privateErApi.date, publishDate)
    if (!isSecondaryFresh(privateErApi.date, publishDate)) {
      const error = new Error(
        `Private er-api comparison source is stale (${privateErApi.date}, age=${privateAgeHours}h)`
      )
      warn(error.message)
      await capture({
        signal: 'fx_secondary_source_stale',
        error,
        context: { workflow: 'daily_publish', source_url: ER_API_URL }
      })
    }
  }

  if (reconciliation.privateComparison) {
    if (reconciliation.privateComparison.intersectionCount < SECONDARY_MIN_CURRENCIES) {
      const error = new Error(
        `Private er-api comparison intersection is incomplete (${reconciliation.privateComparison.intersectionCount}/${SECONDARY_MIN_CURRENCIES})`
      )
      warn(error.message)
      await capture({
        signal: 'fx_secondary_source_incomplete_intersection',
        error,
        context: { workflow: 'daily_publish', source_url: ER_API_URL }
      })
      reconciliation.privateComparison = null
    } else {
      const { warns, refusals } = evaluateCrossSourceAgreement(reconciliation.privateComparison)
      if (warns.length > 0) {
        warn(
          `private cross-source: ${warns.length} intersection currency(ies) diverge beyond the warn band: ${warns
            .slice(0, 8)
            .map((entry) => `${entry.code} ${(entry.relDiff * 100).toFixed(2)}%`)
            .join(', ')}`
        )
      }
      if (refusals.length > 0) {
        const error = new Error(
          `private cross-source disagreement >5% between Frankfurter v2 and er-api: ${refusals.map((entry) => entry.code).join(', ')}`
        )
        await capture({
          signal: 'fx_cross_source_disagreement',
          error,
          context: { workflow: 'daily_publish', refusals }
        })
        throw error
      }
    }
  }

  const summary = reconciliation.privateComparison
    ? `privateCompare intersection=${reconciliation.privateComparison.intersectionCount} maxDrift=${(reconciliation.privateComparison.maxRelDiff * 100).toFixed(3)}% secondaryLagged=${reconciliation.privateComparison.secondaryLagged}`
    : 'frankfurter-v2 blended (no er-api comparison)'
  log(`Sources: published=${reconciliation.publishedSource} upstreamDate=${reconciliation.upstreamDate} stale=${reconciliation.stale} ${summary}`)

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

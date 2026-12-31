// Off-the-fork compact daily FX publisher, atomic range backfill, and
// legacy-Pages-to-R2 migrator.
//
// Replaces the legacy 1,471-file / ~53 MB fork-era Pages blast with compact
// EUR-base objects in R2 using an Iceberg-style linearizable commit protocol:
//   1. Content-addressed immutable writes (`snapshots/YYYY-MM-DD.json` ~4 KB,
//      `archive-years/YYYY.<sha16>.json`)
//   2. Atomic ETag CAS commit of `archive-manifest.json` (single commit point)
//   3. Post-commit derived aliases (`latest.json`, `archive-years/YYYY.json`,
//      `meta.json`) with automatic self-heal on retry.
import sources from '../../../scripts/lib/sources.js'
import snapshotCoverage from '../../../scripts/lib/snapshot-coverage.js'
import crossRate from '../../../scripts/lib/cross-rate.js'
import {
  COMPACT_SCHEMA_VERSION,
  LATEST_KEY,
  MANIFEST_KEY,
  META_KEY,
  computeSnapshotSha256,
  computeTextSha256,
  snapshotKey,
  verifySnapshotDigest,
  yearKey,
} from '../fx-store.mjs'
import {
  UpstreamNotReadyError,
  createFetchJson,
  fetchReconciledRates,
  normalizeTrustedSnapshotRates,
  resolveArchiveDateForPublish,
} from './reconcile.mjs'

const {
  APP_PICKER_CURRENCIES,
  FRANKFURTER_SOURCE_ID,
  BASE_SELF_RATE_EPSILON,
  ER_API_URL,
  FRANKFURTER_URL,
  PRIMARY_MIN_CURRENCIES,
  evaluateCrossSourceAgreement,
  findMissingCurrencyCodes,
  quarantineWithheldCodes,
  normalizeRates,
  parseErApiSnapshot,
  parseFrankfurterSnapshot,
} = sources
const {
  isPlainObject,
  snapshotCurrencyCodes,
  validateSnapshotCoverage,
  withheldCodes,
} = snapshotCoverage
const { computeExactCrossRate } = crossRate

export const HISTORY_DAYS = 30
// Ten years: up to 3,653 days from a receipt to its tenth anniversary, plus the
// receipt's own day, plus one because that evening in the Americas is already the next UTC
// day here. The same number as resplit's archive-window.js. A trip whose receipts have no saved rate looks its rate up each time
// it opens, so a dropped day turns that trip's total into today's rate.
export const SNAPSHOT_RETENTION_DAYS = 3655
const MIN_ARCHIVE_DAYS = 365
const MAX_ARCHIVE_DAYS = SNAPSHOT_RETENTION_DAYS
const MAX_ARCHIVE_GAP_DAYS = 7
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

export function toDateStringUTC(date) {
  return date.toISOString().substring(0, 10)
}

export function dateDaysBeforeUTC(anchorDate, daysBefore) {
  const date = new Date(`${anchorDate}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() - daysBefore)
  return toDateStringUTC(date)
}

export function classifyMissingHistoryDates({
  historyStartDate,
  publicationDate,
  historySnapshots,
  carriedDates = [],
  historyDays = HISTORY_DAYS,
}) {
  const effectiveStartDate = historyStartDate ?? dateDaysBeforeUTC(publicationDate, historyDays - 1)
  const presentDates = new Set(historySnapshots.map((snapshot) => snapshot.date))
  const missingDates = []
  for (let offset = historyDays - 1; offset >= 0; offset -= 1) {
    const date = dateDaysBeforeUTC(publicationDate, offset)
    if (date >= effectiveStartDate && date <= publicationDate && !presentDates.has(date)) {
      missingDates.push(date)
    }
  }
  const carriedSet = new Set(carriedDates)
  let latestCarriedDate = null
  for (const date of carriedSet) {
    if (date < publicationDate && (latestCarriedDate === null || date > latestCarriedDate)) {
      latestCarriedDate = date
    }
  }
  const newMissingDates = []
  const carriedMissingDates = []
  for (const date of missingDates) {
    if (latestCarriedDate === null || date > latestCarriedDate || carriedSet.has(date)) {
      newMissingDates.push(date)
    } else {
      carriedMissingDates.push(date)
    }
  }
  return { missingDates, newMissingDates, carriedMissingDates, latestCarriedDate }
}

export function parseArchiveRecord(date, data) {
  if (isPlainObject(data) && Object.hasOwn(data, 'coverage')) {
    validateSnapshotCoverage(data)
    if (data.date !== date) {
      throw new Error(`Recovery snapshot ${date} names ${data.date}, not ${date}`)
    }
    return {
      date,
      rates: normalizeRates(data.rates),
      coverage: data.coverage,
      ...(typeof data.sha256 === 'string' ? { sha256: data.sha256 } : {}),
    }
  }
  if (
    data?.date !== date ||
    String(data?.base || '').toLowerCase() !== 'eur' ||
    !data?.rates ||
    typeof data.rates !== 'object' ||
    Object.keys(data.rates).length === 0
  ) {
    return null
  }
  return {
    date,
    rates: normalizeRates(data.rates),
    ...(typeof data.sha256 === 'string' ? { sha256: data.sha256 } : {}),
  }
}

export class CompactSnapshotArchive {
  constructor(entries = []) {
    this.files = new Map()
    for (const [date, data] of entries) {
      this.files.set(date, data)
    }
  }

  listDates() {
    return [...this.files.keys()]
      .filter((date) => ISO_DATE.test(date))
      .sort((lhs, rhs) => lhs.localeCompare(rhs))
  }

  loadRecord(date) {
    if (!this.files.has(date)) return null
    return parseArchiveRecord(date, this.files.get(date))
  }

  loadRates(date) {
    return this.loadRecord(date)?.rates ?? null
  }

  save(date, rates, { coverage, sha256 } = {}) {
    const payload = {
      date,
      base: 'eur',
      rates: normalizeRates(rates),
      ...(coverage !== undefined ? { coverage } : {}),
      ...(sha256 ? { sha256 } : {}),
    }
    this.files.set(date, JSON.parse(JSON.stringify(payload)))
  }

  prune({ retentionDays = SNAPSHOT_RETENTION_DAYS, latestDate = null } = {}) {
    const dates = this.listDates()
    if (dates.length === 0) return []
    const effectiveLatestDate = latestDate ?? dates[dates.length - 1]
    const earliestRetainedDate = dateDaysBeforeUTC(effectiveLatestDate, retentionDays - 1)
    const pruned = dates.filter((date) => date < earliestRetainedDate)
    for (const date of pruned) this.files.delete(date)
    return pruned
  }

  loadAll({ latestDate = null } = {}) {
    return this.listDates()
      .filter((date) => latestDate === null || date <= latestDate)
      .map((date) => this.loadRecord(date))
      .filter(Boolean)
      .sort((lhs, rhs) => lhs.date.localeCompare(rhs.date))
  }
}

export function extractQuarantinedStreaks(snapshot) {
  const streaks = {}
  if (!snapshot || typeof snapshot !== 'object') return streaks
  if (snapshot.quarantinedStreaks && typeof snapshot.quarantinedStreaks === 'object') {
    for (const [code, count] of Object.entries(snapshot.quarantinedStreaks)) {
      if (Number.isInteger(count) && count > 0) {
        streaks[String(code).toLowerCase()] = count
      }
    }
  }
  if (Array.isArray(snapshot.quarantinedAnomalies)) {
    for (const entry of snapshot.quarantinedAnomalies) {
      const code = typeof entry?.code === 'string' ? entry.code.toLowerCase() : ''
      if (code && !streaks[code]) {
        streaks[code] = 1
      }
    }
  }
  return streaks
}

/** Quarantine streaks published on `date`; null when they cannot be read. */
async function loadQuarantinedStreaks({ store, date }) {
  if (!date) return {}
  const snapshot = await store.readSnapshot(date).catch(() => null)
  return snapshot ? extractQuarantinedStreaks(snapshot) : null
}

/**
 * Load the existing compact archive and its CAS ETags from `store`.
 * Returns an empty archive on cold start (when `archive-manifest.json` does not exist yet).
 */
export async function loadCompactArchive(store) {
  const manifestResult = await store.readManifest()
  if (!manifestResult || !manifestResult.manifest) {
    return {
      archive: new CompactSnapshotArchive([]),
      manifest: null,
      manifestEtag: null,
      yearEtags: new Map(),
    }
  }
  const { manifest, etag: manifestEtag } = manifestResult
  if (!isPlainObject(manifest) || !Array.isArray(manifest.availableDates)) {
    throw new Error('Compact archive manifest has no availableDates')
  }
  const years = [...new Set(manifest.availableDates.map((date) => String(date).slice(0, 4)))].sort()
  const yearEtags = new Map()
  const entries = []
  for (const year of years) {
    const expectedSha256 = manifest.yearDigests?.[year] ?? null
    const objectKey = manifest.yearKeys?.[year] ?? null
    const loaded = typeof store.readYearWithEtag === 'function'
      ? await store.readYearWithEtag(year, { expectedSha256, objectKey })
      : { payload: await store.readYear(year, { expectedSha256, objectKey }), etag: null }
    if (!loaded || !isPlainObject(loaded.payload) || loaded.payload.base !== 'eur' || !Array.isArray(loaded.payload.snapshots)) {
      throw new Error(`Compact archive year ${year} payload is malformed`)
    }
    yearEtags.set(year, loaded.etag ?? null)
    for (const snapshot of loaded.payload.snapshots) {
      const data = {
        date: snapshot?.date,
        base: 'eur',
        rates: snapshot?.rates,
        ...(snapshot && Object.hasOwn(snapshot, 'coverage') ? { coverage: snapshot.coverage } : {}),
        ...(typeof snapshot?.sha256 === 'string' ? { sha256: snapshot.sha256 } : {}),
      }
      entries.push([snapshot?.date, data])
    }
  }

  const dates = entries.map(([date]) => date)
  const sortedDates = [...dates].sort((lhs, rhs) => String(lhs).localeCompare(String(rhs)))
  const expectedDates = [...manifest.availableDates].sort((lhs, rhs) => lhs.localeCompare(rhs))
  if (new Set(dates).size !== dates.length) {
    throw new Error('Compact archive-years payloads repeat a date')
  }
  if (sortedDates.length !== expectedDates.length || sortedDates.some((date, idx) => date !== expectedDates[idx])) {
    throw new Error(
      `Compact archive-years dates (${sortedDates.length}) do not match archive-manifest availableDates (${expectedDates.length})`
    )
  }

  return {
    archive: new CompactSnapshotArchive(entries),
    manifest,
    manifestEtag,
    yearEtags,
  }
}

export function buildIncompleteDates(snapshots, supportedCurrencies) {
  return snapshots
    .map((snapshot) => {
      const withheld = withheldCodes(snapshot.coverage)
      const missing = supportedCurrencies.filter((code) => {
        const rate = snapshot.rates[code]
        return !(Number.isFinite(rate) && rate > 0)
      })
      const absentCodes = [...new Set([...missing, ...withheld])].sort((lhs, rhs) => lhs.localeCompare(rhs))
      if (absentCodes.length === 0) return null
      return {
        date: snapshot.date,
        absentCodes,
        partialRecovery: snapshot.coverage?.complete === false,
      }
    })
    .filter(Boolean)
    .sort((lhs, rhs) => lhs.date.localeCompare(rhs.date))
}

function computeGapCount(sortedDates) {
  let gapCount = 0
  for (let index = 1; index < sortedDates.length; index += 1) {
    const previous = sortedDates[index - 1]
    const current = sortedDates[index]
    if (!previous || !current) continue
    const diffDays = daysBetween(previous, current)
    if (diffDays > 1) gapCount += diffDays - 1
  }
  return gapCount
}

/**
 * Build the complete compact-v2 object set in memory (all minified JSON,
 * EUR-base only, SHA-256 content-hashed).
 */
export async function buildCompactPackage({
  dateToday,
  latestRates,
  archiveSnapshots,
  reconciliation = null,
  generatedAt,
  touchedYears = null,
  quarantinedStreaks = reconciliation?.quarantinedStreaks,
  previousSupportedCurrencies = [],
}) {
  const normalizedLatestRates = normalizeRates(latestRates)
  const snapshotDigests = {}
  const enrichedSnapshots = []

  for (const snapshot of archiveSnapshots) {
    const rates = normalizeRates(snapshot.rates)
    const sha256 = await computeSnapshotSha256({
      date: snapshot.date,
      base: 'eur',
      rates,
      ...(snapshot.coverage !== undefined ? { coverage: snapshot.coverage } : {}),
    })
    snapshotDigests[snapshot.date] = sha256
    enrichedSnapshots.push({
      date: snapshot.date,
      rates,
      sha256,
      ...(snapshot.coverage !== undefined ? { coverage: snapshot.coverage } : {}),
    })
  }
  enrichedSnapshots.sort((lhs, rhs) => lhs.date.localeCompare(rhs.date))

  const latestSha256 = await computeSnapshotSha256({
    date: dateToday,
    base: 'eur',
    rates: normalizedLatestRates,
  })
  snapshotDigests[dateToday] = latestSha256

  const reconciliationMetadata = reconciliation
    ? {
      publishedSource: reconciliation.publishedSource,
      upstreamDate: reconciliation.upstreamDate ?? reconciliation.publishedDate ?? dateToday,
      stale: reconciliation.stale,
      sources: reconciliation.sources,
      agreement: reconciliation.agreement ?? null,
      trustedCurrencyBaseline: reconciliation.trustedCurrencyBaseline,
      ...(reconciliation.quarantinedAnomalies?.length
        ? {
          quarantinedAnomalies: reconciliation.quarantinedAnomalies,
          ...(reconciliation.quarantinedStreaks && Object.keys(reconciliation.quarantinedStreaks).length > 0
            ? { quarantinedStreaks: reconciliation.quarantinedStreaks }
            : {}),
        }
        : {}),
    }
    : {}

  const snapshotObject = {
    schemaVersion: COMPACT_SCHEMA_VERSION,
    date: dateToday,
    base: 'eur',
    rates: normalizedLatestRates,
    sha256: latestSha256,
    ...reconciliationMetadata,
  }

  const latestObject = {
    ...snapshotObject,
    generatedAt,
  }

  const byYear = new Map()
  for (const snapshot of enrichedSnapshots) {
    const year = snapshot.date.slice(0, 4)
    if (!byYear.has(year)) {
      byYear.set(year, {
        schemaVersion: COMPACT_SCHEMA_VERSION,
        year,
        base: 'eur',
        snapshots: [],
      })
    }
    byYear.get(year).snapshots.push(snapshot)
  }

  const yearObjects = new Map()
  const yearTexts = new Map()
  const yearDigests = {}
  const yearKeys = {}
  for (const year of [...byYear.keys()].sort()) {
    const payload = byYear.get(year)
    payload.snapshots.sort((lhs, rhs) => lhs.date.localeCompare(rhs.date))
    const text = JSON.stringify(payload)
    const digest = await computeTextSha256(text)
    yearObjects.set(year, payload)
    yearTexts.set(year, text)
    yearDigests[year] = digest
    yearKeys[year] = yearKey(year, digest.slice(0, 16))
  }

  const availableDates = enrichedSnapshots.map((snapshot) => snapshot.date)
  // A withheld currency stays known, and currencies previously supported by
  // the published manifest stay known across a source switch so old receipts
  // in legacy fiat currencies keep converting (without admitting pre-2026
  // crypto codes that were never in supportedCurrencies).
  const activeCurrencies = [
    ...Object.keys(normalizedLatestRates),
    ...quarantineWithheldCodes({ rates: normalizedLatestRates, quarantinedStreaks }),
  ].sort()
  const preservedSupported = Array.isArray(previousSupportedCurrencies)
    ? previousSupportedCurrencies.map((code) => String(code).toLowerCase()).filter((code) => /^[a-z]{3}$/.test(code))
    : []
  const supportedCurrencies = [...new Set([...activeCurrencies, ...preservedSupported])].sort()
  const incompleteDates = buildIncompleteDates(enrichedSnapshots, activeCurrencies)
  const gapCount = computeGapCount(availableDates)

  const historyStartDate = dateDaysBeforeUTC(dateToday, HISTORY_DAYS - 1)
  const historySnapshots = enrichedSnapshots.filter(
    (snapshot) => snapshot.date >= historyStartDate && snapshot.date <= dateToday
  )

  const crossSource = reconciliation
    ? {
      publishedSource: reconciliation.publishedSource,
      stale: reconciliation.stale,
      intersectionCount: reconciliation.agreement ? reconciliation.agreement.intersectionCount : 0,
      maxRelDiff: reconciliation.agreement ? reconciliation.agreement.maxRelDiff : 0,
      secondaryLagged: reconciliation.agreement ? reconciliation.agreement.secondaryLagged : false,
    }
    : null

  const archiveManifest = {
    schemaVersion: COMPACT_SCHEMA_VERSION,
    generatedAt,
    base: 'eur',
    earliestDate: availableDates[0] ?? null,
    latestDate: availableDates[availableDates.length - 1] ?? null,
    latestSha256,
    availableDates,
    gapCount,
    activeCurrencies,
    supportedCurrencies,
    incompleteDates,
    yearKeys,
    yearDigests,
    snapshotDigests,
    ...(crossSource ? { crossSource } : {}),
  }

  const metaObject = {
    schemaVersion: COMPACT_SCHEMA_VERSION,
    generatedAt,
    latestDate: dateToday,
    latestSha256,
    currencyCount: Object.keys(normalizedLatestRates).length,
    historyDays: HISTORY_DAYS,
    availableSnapshotDates: availableDates,
    availableHistoryDates: historySnapshots.map((snapshot) => snapshot.date),
    archiveMode: 'immutable',
    archiveEarliestDate: archiveManifest.earliestDate,
    archiveLatestDate: archiveManifest.latestDate,
    archiveGapCount: archiveManifest.gapCount,
    archiveIncompleteDateCount: incompleteDates.length,
    sources: reconciliation ? reconciliation.sources.map((source) => source.source) : [FRANKFURTER_SOURCE_ID],
    crossSource,
  }

  const snapshotText = JSON.stringify(snapshotObject)
  const latestText = JSON.stringify(latestObject)
  const metaText = JSON.stringify(metaObject)
  const manifestText = JSON.stringify(archiveManifest)
  const [metaSha256, manifestSha256] = await Promise.all([
    computeTextSha256(metaText),
    computeTextSha256(manifestText),
  ])

  const effectiveTouchedYears = touchedYears
    ? [...new Set(touchedYears)].filter((year) => yearTexts.has(year)).sort()
    : [...yearTexts.keys()].sort()

  const writePlanBytes =
    snapshotText.length +
    latestText.length +
    metaText.length +
    manifestText.length +
    effectiveTouchedYears.reduce((sum, year) => sum + yearTexts.get(year).length, 0)

  return {
    snapshotObject,
    snapshotText,
    latestObject,
    latestText,
    latestSha256,
    metaObject,
    metaText,
    metaSha256,
    archiveManifest,
    manifestText,
    manifestSha256,
    yearObjects,
    yearTexts,
    yearKeys,
    yearDigests,
    snapshotDigests,
    historySnapshots,
    touchedYears: effectiveTouchedYears,
    objectCount: 4 + 2 * effectiveTouchedYears.length,
    totalBytes: writePlanBytes,
    snapshotBytes: snapshotText.length,
  }
}

export function computeRateSanity(todayRates, priorRates, { maxRatio = 2.0, warnRatio = 1.15 } = {}) {
  const gross = []
  const warns = []
  for (const [code, rate] of Object.entries(todayRates || {})) {
    const prev = priorRates && priorRates[code]
    if (!Number.isFinite(prev) || prev <= 0 || !Number.isFinite(rate) || rate <= 0) continue
    const ratio = rate / prev
    if (ratio > maxRatio || ratio < 1 / maxRatio) {
      gross.push({ code, prev, rate, ratio })
    } else if (ratio > warnRatio || ratio < 1 / warnRatio) {
      warns.push({ code, ratio })
    }
  }
  return { gross, warns }
}

/**
 * Fail-closed validator for a compact-v2 package before any write to R2.
 * Preserves every safety gate from the legacy validator (currency count,
 * EUR=1, trusted baseline, currency-set continuity, 2x rate-sanity, 5%
 * cross-source agreement, retention bounds) plus SHA-256 digest verification.
 */
export async function validateCompactPackage({
  pkg,
  priorSnapshot = null,
  sameDayCommittedSnapshot = null,
  strictHistoryCoverage = false,
  requireFullArchiveSpan = true,
  warn = () => {},
}) {
  const warnIf = (condition, message) => {
    if (condition) warn(`validate-compact: WARNING ${message}`)
  }

  const {
    snapshotObject: snapshot,
    latestObject: latest,
    metaObject: meta,
    archiveManifest: manifest,
    yearObjects,
    yearTexts,
  } = pkg

  const codes = Object.keys(snapshot.rates || {}).sort()
  ensure(codes.length >= PRIMARY_MIN_CURRENCIES, `Expected >= ${PRIMARY_MIN_CURRENCIES} currencies, got ${codes.length}`)
  ensure(isIsoDate(snapshot.date), 'snapshot date is not ISO yyyy-mm-dd')
  ensure(snapshot.base === 'eur', `snapshot base expected "eur", got "${snapshot.base}"`)
  ensure(
    Number.isFinite(snapshot.rates.eur) && approximatelyEqual(snapshot.rates.eur, 1, BASE_SELF_RATE_EPSILON),
    `snapshot EUR self-rate must equal 1, got ${snapshot.rates.eur}`
  )
  const missingPicker = APP_PICKER_CURRENCIES.filter((code) => !(Number.isFinite(snapshot.rates[code]) && snapshot.rates[code] > 0))
  ensure(
    missingPicker.length === 0,
    `snapshot missing required app picker currency(ies): ${missingPicker.join(', ')}`
  )
  ensure(
    snapshot.publishedSource !== 'er-api',
    'publishedSource must never be er-api; only Frankfurter v2 blended rates may be published'
  )
  if (snapshot.upstreamDate !== undefined) {
    ensure(
      snapshot.upstreamDate === snapshot.date,
      `snapshot upstreamDate ${snapshot.upstreamDate} does not match snapshot date ${snapshot.date}; refusing to relabel rates`
    )
  }
  ensure(isIsoDate(meta.latestDate), 'meta latestDate invalid')
  ensure(
    snapshot.date === meta.latestDate && latest.date === meta.latestDate && manifest.latestDate === meta.latestDate,
    `snapshot/latest/meta/manifest date mismatch (${snapshot.date}, ${latest.date}, ${meta.latestDate}, ${manifest.latestDate})`
  )

  // Cryptographic integrity checks across snapshot, latest, years, and manifest.
  await verifySnapshotDigest(snapshot, manifest.latestSha256, snapshotKey(snapshot.date))
  await verifySnapshotDigest(latest, manifest.latestSha256, LATEST_KEY)
  ensure(
    manifest.snapshotDigests?.[snapshot.date] === manifest.latestSha256,
    'manifest snapshotDigests missing or mismatched latestSha256'
  )
  for (const [year, yearText] of yearTexts.entries()) {
    const computed = await computeTextSha256(yearText)
    ensure(manifest.yearDigests?.[year] === computed, `manifest yearDigests[${year}] mismatch`)
    const yearObj = yearObjects.get(year)
    ensure(yearObj?.base === 'eur' && Array.isArray(yearObj?.snapshots), `malformed year payload ${year}`)
  }

  if (snapshot.publishedSource) {
    const publishedSource = Array.isArray(snapshot.sources)
      ? snapshot.sources.find((source) => source.source === snapshot.publishedSource)
      : null
    ensure(
      publishedSource?.date === snapshot.date,
      `published source date must match snapshot date, got ${publishedSource?.date || 'missing'} vs ${snapshot.date}`
    )
  }

  // Verify edge cross-rate math on core pairs before publishing.
  const fromCode = pickCode(codes, ['usd', 'eur', 'aed'])
  const toCode = pickCode(codes, ['eur', 'usd', 'gbp', 'myr'])
  const sampleRate = computeExactCrossRate(snapshot.rates, fromCode, toCode)
  ensure(Number.isFinite(sampleRate) && sampleRate > 0, `invalid sample cross-rate ${fromCode}->${toCode}`)

  const withheld = quarantineWithheldCodes(snapshot)
  ensure(
    withheld.every((code) => manifest.supportedCurrencies?.includes(code)),
    `archive supportedCurrencies missing withheld currency: ${withheld.join(', ')}`
  )
  if (snapshot.trustedCurrencyBaseline) {
    validateTrustedCurrencyBaseline({
      baseline: snapshot.trustedCurrencyBaseline,
      withheld,
      candidateRates: snapshot.rates,
      snapshotDate: snapshot.date,
      publishedSource: snapshot.publishedSource ?? FRANKFURTER_SOURCE_ID,
      priorSnapshot,
      priorDate: priorSnapshot?.date ?? null,
      sameDayCommittedSnapshot: sameDayCommittedSnapshot?.date === snapshot.date ? sameDayCommittedSnapshot : null,
    })
  }

  if (priorSnapshot) {
    const pickerSet = new Set(APP_PICKER_CURRENCIES)
    const sameSource = (priorSnapshot.publishedSource ?? null) === (snapshot.publishedSource ?? FRANKFURTER_SOURCE_ID)
    const requiredPriorCodes = sameSource
      ? snapshotCurrencyCodes(priorSnapshot)
      : snapshotCurrencyCodes(priorSnapshot).filter((code) => pickerSet.has(code))
    const priorRequiredRates = Object.fromEntries(requiredPriorCodes.map((code) => [code, 1]))
    const missingCodes = findMissingCurrencyCodes(snapshot.rates, priorRequiredRates)
      .filter((code) => !withheld.includes(code))
    ensure(
      missingCodes.length === 0,
      `currency-set continuity: snapshot missing ${missingCodes.length} trusted ${missingCodes.length === 1 ? 'currency' : 'currencies'} vs ${priorSnapshot.date}: ${missingCodes.slice(0, 12).join(', ')}`
    )
    const { gross, warns } = computeRateSanity(snapshot.rates, priorSnapshot.rates)
    warnIf(
      warns.length > 0,
      `rate-sanity: ${warns.length} currency(ies) moved >15% vs ${priorSnapshot.date}: ${warns
        .slice(0, 8)
        .map((w) => `${w.code} ${w.ratio.toFixed(2)}x`)
        .join(', ')}`
    )
    ensure(
      gross.length === 0,
      `rate-sanity: ${gross.length} currency(ies) jumped >2x vs ${priorSnapshot.date} - likely a bad upstream rate, refusing to publish: ${gross
        .slice(0, 8)
        .map((g) => `${g.code} ${g.prev}->${g.rate} (${g.ratio.toFixed(2)}x)`)
        .join(', ')}`
    )
  } else {
    warnIf(true, 'rate-sanity: no prior archived day before latestDate to compare - value gate skipped')
  }

  const { warns: crossWarns, refusals: crossRefusals } = evaluateCrossSourceAgreement(snapshot.agreement)
  warnIf(
    crossWarns.length > 0,
    `cross-source: ${crossWarns.length} intersection currency(ies) diverge beyond the warn band: ${crossWarns
      .slice(0, 8)
      .map((entry) => `${entry.code} ${(entry.relDiff * 100).toFixed(2)}%`)
      .join(', ')}`
  )
  ensure(
    crossRefusals.length === 0,
    `cross-source: ${crossRefusals.length} intersection currency(ies) disagree >5% between er-api and Frankfurter — likely a bad upstream rate, refusing to publish: ${crossRefusals
      .slice(0, 8)
      .map((entry) => `${entry.code} ${(entry.relDiff * 100).toFixed(2)}%`)
      .join(', ')}`
  )

  ensure(isIsoDate(manifest.earliestDate), 'archive earliestDate invalid')
  ensure(isIsoDate(manifest.latestDate), 'archive latestDate invalid')
  ensure(Array.isArray(manifest.availableDates) && manifest.availableDates.length > 0, 'archive availableDates missing')
  ensure(manifest.availableDates[0] === manifest.earliestDate, 'archive earliestDate mismatch')
  ensure(manifest.availableDates[manifest.availableDates.length - 1] === manifest.latestDate, 'archive latestDate mismatch')
  ensure(Number.isInteger(manifest.gapCount) && manifest.gapCount >= 0, 'archive gapCount invalid')
  ensure(
    manifest.availableDates.length <= MAX_ARCHIVE_DAYS,
    `archive availableDates must not exceed ${MAX_ARCHIVE_DAYS} dates, got ${manifest.availableDates.length}`
  )
  const spanDays = daysBetween(manifest.earliestDate, manifest.latestDate) + 1
  if (requireFullArchiveSpan) {
    ensure(
      spanDays >= MIN_ARCHIVE_DAYS,
      `archive date span must cover at least ${MIN_ARCHIVE_DAYS} days, got ${manifest.earliestDate}..${manifest.latestDate}`
    )
  }
  ensure(
    spanDays <= MAX_ARCHIVE_DAYS,
    `archive date span must not exceed ${MAX_ARCHIVE_DAYS} days, got ${manifest.earliestDate}..${manifest.latestDate}`
  )
  warnIf(
    manifest.gapCount > MAX_ARCHIVE_GAP_DAYS,
    `archive gapCount above target ${MAX_ARCHIVE_GAP_DAYS}: got ${manifest.gapCount}`
  )
  ensure(
    Array.isArray(manifest.supportedCurrencies) && manifest.supportedCurrencies.includes(fromCode),
    'archive supportedCurrencies missing sample code'
  )

  // 30-day history window validation.
  const historyDates = meta.availableHistoryDates
  ensure(Array.isArray(historyDates) && historyDates.includes(meta.latestDate), `history points must include latestDate ${meta.latestDate}`)
  const startDate = dateDaysBeforeUTC(meta.latestDate, HISTORY_DAYS - 1)
  const expectedDates = enumerateDates(startDate, meta.latestDate)
  const expectedSet = new Set(expectedDates)
  const dateSet = new Set(historyDates)
  const outside = historyDates.filter((date) => !expectedSet.has(date))
  ensure(outside.length === 0, `history points outside ${startDate}..${meta.latestDate}: ${outside.join(', ')}`)
  const missingHistory = expectedDates.filter((date) => !dateSet.has(date))
  if (missingHistory.length > 0) {
    const message = `history/30d calendar coverage incomplete: available ${historyDates.length}/${HISTORY_DAYS}, missing ${missingHistory.length} day(s)`
    if (strictHistoryCoverage) throw new Error(message)
    warnIf(true, message)
  }

  return {
    summary: `validate-compact: OK (${codes.length} currencies, objects=${pkg.objectCount}, bytes=${pkg.totalBytes}, sample=${fromCode}->${toCode}, sha256=${manifest.latestSha256.slice(0, 12)})`,
  }
}

function assertArchiveCarried({ carriedRecords, archiveSnapshots, publicationDate }) {
  const earliestRetained = dateDaysBeforeUTC(publicationDate, SNAPSHOT_RETENTION_DAYS - 1)
  const next = new Map(archiveSnapshots.map((snapshot) => [snapshot.date, snapshot]))
  for (const [date, record] of carriedRecords) {
    if (!record || date < earliestRetained || date >= publicationDate) continue
    const carried = next.get(date)
    const same = carried &&
      JSON.stringify(carried.rates) === JSON.stringify(record.rates) &&
      JSON.stringify(carried.coverage ?? null) === JSON.stringify(record.coverage ?? null)
    if (!same) {
      throw new Error(`Archive date ${date} would change or disappear; refusing publish`)
    }
  }
}

async function isAlreadyPublishedToday({ store, manifest, publishDate }) {
  if (!manifest || manifest.latestDate !== publishDate) return false
  let latest
  try {
    latest = await store.readLatest()
  } catch {
    return false
  }
  if (
    !latest ||
    latest.date !== publishDate ||
    String(latest.base || '').toLowerCase() !== 'eur' ||
    (manifest.latestSha256 && latest.sha256 !== manifest.latestSha256)
  ) {
    return false
  }
  const usdEur = computeExactCrossRate(latest.rates, 'USD', 'EUR')
  return Number.isFinite(usdEur) && usdEur > 0
}

async function healDerivedAliases({ store, archive, manifest, now }) {
  const publishDate = manifest?.latestDate
  if (!publishDate) return null
  const committedSnap = await store.readSnapshot(publishDate, { expectedSha256: manifest.latestSha256 ?? null })
  if (!committedSnap) return null
  const committedYears = Object.keys(manifest.yearKeys || manifest.yearDigests || {}).sort()
  const healedPkg = await buildCompactPackage({
    dateToday: publishDate,
    latestRates: committedSnap.rates,
    archiveSnapshots: archive.loadAll({ latestDate: publishDate }),
    reconciliation: committedSnap.publishedSource
      ? {
        publishedSource: committedSnap.publishedSource,
        upstreamDate: committedSnap.upstreamDate ?? committedSnap.date ?? publishDate,
        stale: Boolean(committedSnap.stale),
        sources: committedSnap.sources ?? [],
        agreement: committedSnap.agreement ?? null,
        trustedCurrencyBaseline: committedSnap.trustedCurrencyBaseline ?? null,
        quarantinedAnomalies: committedSnap.quarantinedAnomalies ?? [],
        quarantinedStreaks: committedSnap.quarantinedStreaks ?? {},
      }
      : null,
    generatedAt: manifest.generatedAt || now.toISOString(),
    touchedYears: committedYears.length > 0 ? committedYears : undefined,
    previousSupportedCurrencies: manifest.supportedCurrencies ?? [],
  })
  for (const year of healedPkg.touchedYears) {
    const expectedDigest = manifest.yearDigests?.[year]
    if (expectedDigest && healedPkg.yearDigests[year] !== expectedDigest) {
      throw new Error(`Self-heal digest mismatch for archive-years/${year}.json`)
    }
    await store.putYear(year, healedPkg.yearTexts.get(year), healedPkg.yearDigests[year])
  }
  await store.putMeta(healedPkg.metaText, healedPkg.metaSha256)
  await store.putLatest(healedPkg.latestText, healedPkg.latestSha256)
  return healedPkg
}

/**
 * Daily compact FX publish targeting an R2 `FxArchiveStore`.
 *
 * Fail-closed sequence:
 *   1. Idempotency gate (2 reads, 0 writes if today is already verified live)
 *   2. Load archive + CAS ETags + prior quarantined streaks
 *   3. Fetch & reconcile upstream (er-api + Frankfurter + bounded quarantine)
 *   4. Build & validate compact artifacts in memory (~1.1 MB max, <5 ms)
 *   5. Linearizable commit: immutable snapshot + immutable content-addressed year ->
 *      CAS manifest -> derived aliases (`latest.json`, unversioned year alias, `meta.json`)
 *   6. Immediate strong read-after-write verification
 */
export async function runCompactDailyPublish({
  now = new Date(),
  fetchImpl = fetch,
  store,
  capture = async () => {},
  dryRun = false,
  enablePrivateErApiCheck = false,
  requireFullArchiveSpan = true,
  log = () => {},
  warn = () => {},
  telemetry = {},
}) {
  const reported = new WeakSet()
  const report = async (issue) => {
    if (issue.error) reported.add(issue.error)
    await capture(issue)
  }

  try {
    const publishDate = toDateStringUTC(now)
    const fetchJson = createFetchJson(fetchImpl)

    const { archive, manifest: baselineManifest, manifestEtag, yearEtags } = await loadCompactArchive(store)
    if (baselineManifest?.latestDate && baselineManifest.latestDate > publishDate) {
      throw new Error(`Published latestDate (${baselineManifest.latestDate}) is ahead of ${publishDate}`)
    }
    if (!dryRun && await isAlreadyPublishedToday({ store, manifest: baselineManifest, publishDate })) {
      telemetry.served = { production: publishDate }
      return { status: 'already_published', publishDate }
    }

    // Self-heal derived aliases if an earlier run committed archive-manifest.json
    // for today but crashed before updating all unversioned year aliases / meta.json / latest.json.
    if (!dryRun && baselineManifest?.latestDate === publishDate) {
      const healedPkg = await healDerivedAliases({ store, archive, manifest: baselineManifest, now })
      if (healedPkg) {
        telemetry.served = { production: publishDate }
        return {
          status: 'published',
          publishDate,
          objectCount: 2 + healedPkg.touchedYears.length,
          totalBytes: healedPkg.totalBytes,
          snapshotBytes: healedPkg.snapshotBytes,
          sha256: healedPkg.latestSha256,
        }
      }
    }

    const carriedRecords = new Map(archive.listDates().map((date) => [date, archive.loadRecord(date)]))
    const priorDates = archive.listDates().filter((date) => date < publishDate)
    const priorDate = priorDates.length > 0 ? priorDates[priorDates.length - 1] : null
    const priorSnapshotDoc = priorDate ? await store.readSnapshot(priorDate).catch(() => null) : null
    const priorPublishedSource = priorSnapshotDoc?.publishedSource ?? null
    const sameSourceAsPrior = priorPublishedSource === FRANKFURTER_SOURCE_ID
    // Quarantine streaks and withheld-currency inference belong to the same
    // upstream source; legacy er-api streaks (e.g. zwg/zwl) must not carry
    // over when switching to Frankfurter v2.
    const priorQuarantinedStreaks = !priorDate
      ? {}
      : !priorSnapshotDoc
        ? null
        : sameSourceAsPrior
          ? extractQuarantinedStreaks(priorSnapshotDoc)
          : {}
    const knownCurrencies = sameSourceAsPrior
      ? (baselineManifest?.activeCurrencies ?? baselineManifest?.supportedCurrencies ?? [])
      : (priorSnapshotDoc ? APP_PICKER_CURRENCIES : (baselineManifest?.activeCurrencies ?? baselineManifest?.supportedCurrencies ?? []))

    let reconciled
    try {
      reconciled = await fetchReconciledRates({
        publishDate,
        now,
        archive,
        fetchJson,
        capture: report,
        warn,
        log,
        priorQuarantinedStreaks,
        priorPublishedSource,
        knownCurrencies,
        enablePrivateErApiCheck,
        onMetadata: (metadata) => Object.assign(telemetry, metadata),
      })
    } catch (error) {
      if (error instanceof UpstreamNotReadyError) {
        return {
          status: 'waiting_for_upstream',
          publishDate,
          upstreamDate: error.upstreamDate,
          ...(error.laggedCurrencies?.length ? { laggedCurrencies: error.laggedCurrencies } : {}),
        }
      }
      throw error
    }

    const { rates: latestRates, reconciliation, sameDayCommittedSnapshot } = reconciled
    const publicationDate = resolveArchiveDateForPublish({ publishDate, reconciliation })
    log(`Fetched ${Object.keys(latestRates).length} currencies for ${publicationDate} (source=${reconciliation.publishedSource})`)

    archive.save(publicationDate, latestRates)
    const prunedDates = archive.prune({ retentionDays: SNAPSHOT_RETENTION_DAYS, latestDate: publicationDate })
    const archiveSnapshots = archive.loadAll({ latestDate: publicationDate })
    assertArchiveCarried({ carriedRecords, archiveSnapshots, publicationDate })

    const historyStartDate = dateDaysBeforeUTC(publicationDate, HISTORY_DAYS - 1)
    const historySnapshots = archiveSnapshots.filter(
      (snapshot) => snapshot.date >= historyStartDate && snapshot.date <= publicationDate
    )
    if (historySnapshots.length < HISTORY_DAYS) {
      const carriedDates = [...carriedRecords.entries()]
        .filter(([, record]) => record !== null)
        .map(([date]) => date)
      const { missingDates, newMissingDates, carriedMissingDates } = classifyMissingHistoryDates({
        historyStartDate,
        publicationDate,
        historySnapshots,
        carriedDates,
        historyDays: HISTORY_DAYS,
      })
      const message =
        `History/30d calendar window incomplete: got ${historySnapshots.length}/${HISTORY_DAYS} snapshots for ${historyStartDate}..${publicationDate}` +
        (missingDates.length > 0 ? ` (missing: ${missingDates.join(', ')})` : '')
      if (newMissingDates.length > 0) {
        const error = new Error(message)
        await report({
          signal: 'history_window_shorter_than_30_days',
          error,
          context: {
            workflow: 'daily_publish',
            latest_date: publicationDate,
            history_start_date: historyStartDate,
            available_history_days: historySnapshots.length,
            required_history_days: HISTORY_DAYS,
            missing_dates: missingDates,
            new_missing_dates: newMissingDates,
            carried_missing_dates: carriedMissingDates,
          },
        })
      }
      warn(message)
    }

    const touchedYears = new Set([publicationDate.slice(0, 4)])
    for (const prunedDate of prunedDates) {
      touchedYears.add(prunedDate.slice(0, 4))
    }

    const pkg = await buildCompactPackage({
      dateToday: publicationDate,
      latestRates,
      archiveSnapshots,
      reconciliation,
      generatedAt: now.toISOString(),
      touchedYears: [...touchedYears],
      previousSupportedCurrencies: baselineManifest?.supportedCurrencies ?? [],
    })

    const priorSnapshot = priorDate
      ? { ...archive.loadRecord(priorDate), publishedSource: priorPublishedSource }
      : null
    try {
      const { summary } = await validateCompactPackage({
        pkg,
        priorSnapshot,
        sameDayCommittedSnapshot,
        requireFullArchiveSpan: requireFullArchiveSpan && Boolean(baselineManifest && baselineManifest.availableDates.length >= MIN_ARCHIVE_DAYS - MAX_ARCHIVE_GAP_DAYS),
        warn,
      })
      log(summary)
    } catch (error) {
      await report({
        signal: 'validate_package_failed',
        error,
        context: { workflow: 'daily_publish', script: 'validate_compact_package' },
      })
      throw error
    }

    telemetry.fileCount = pkg.objectCount
    telemetry.totalBytes = pkg.totalBytes

    if (dryRun) {
      return {
        status: 'dry_run',
        publishDate: publicationDate,
        objectCount: pkg.objectCount,
        totalBytes: pkg.totalBytes,
        snapshotBytes: pkg.snapshotBytes,
        sha256: pkg.latestSha256,
      }
    }

    // Linearizable commit order:
    //   1. Write content-addressed immutable objects (invisible until manifest commits):
    //      `snapshots/{date}.json` and `archive-years/{year}.{sha16}.json`
    //   2. Atomic CAS commit of `archive-manifest.json` (single linearization point)
    //   3. Post-commit derived aliases: unversioned `archive-years/{year}.json`,
    //      `meta.json`, and `latest.json` LAST (serving as the alias completion marker
    //      so any crash in step 3 triggers self-heal on retry).
    await store.putSnapshotImmutable(publicationDate, pkg.snapshotText, pkg.latestSha256)
    for (const year of pkg.touchedYears) {
      await store.putYearImmutable(year, pkg.yearTexts.get(year), pkg.yearDigests[year])
    }
    await store.commitManifest(pkg.manifestText, {
      expectedEtag: manifestEtag,
      sha256: pkg.manifestSha256,
    })
    for (const year of pkg.touchedYears) {
      await store.putYear(year, pkg.yearTexts.get(year), pkg.yearDigests[year])
    }
    await store.putMeta(pkg.metaText, pkg.metaSha256)
    await store.putLatest(pkg.latestText, pkg.latestSha256)

    // Strong read-after-write verification (no 24x5s polling loop needed on R2).
    const confirmedManifest = await store.readManifest()
    const confirmedLatest = await store.readLatest({ expectedSha256: pkg.latestSha256 })
    if (
      confirmedManifest?.manifest?.latestDate !== publicationDate ||
      confirmedManifest?.manifest?.latestSha256 !== pkg.latestSha256 ||
      confirmedLatest?.date !== publicationDate ||
      !(computeExactCrossRate(confirmedLatest.rates, 'USD', 'EUR') > 0)
    ) {
      throw new Error(`Compact store readback failed immediately after commit for ${publicationDate}`)
    }

    telemetry.served = { production: publicationDate }
    telemetry.uploadedCount = pkg.objectCount
    log(`Published ${publicationDate} compact-v2: ${pkg.objectCount} objects, ${pkg.totalBytes} bytes (snapshot ${pkg.snapshotBytes} bytes, sha256=${pkg.latestSha256.slice(0, 12)})`)

    return {
      status: 'published',
      publishDate: publicationDate,
      objectCount: pkg.objectCount,
      totalBytes: pkg.totalBytes,
      snapshotBytes: pkg.snapshotBytes,
      sha256: pkg.latestSha256,
    }
  } catch (error) {
    const normalized = error instanceof Error ? error : new Error(String(error))
    if (!reported.has(normalized)) {
      await report({
        signal: 'currency_publish_failed',
        error: normalized,
        context: { workflow: 'daily_publish', script: 'compact_currency_publish' },
      })
    }
    throw normalized
  }
}

/**
 * Atomic date-range backfill into the compact R2 store.
 *
 * Accepts an array of either:
 *   - `{ kind: 'saved_upstream', date, generatedAt, erApiText, frankfurterText }`
 *   - `{ kind: 'recovery', date, rates, coverage }` (audited hash-bound recovery record)
 *
 * Validates every day upfront, never mutates already-published dates, inserts
 * all missing days oldest-first into touched year bundles, advances `latest.json`
 * ONLY when a backfilled day is newer than the current manifest `latestDate`,
 * and commits ONE atomic `archive-manifest.json` with ETag CAS.
 */
export async function runCompactRangeBackfill({
  days,
  store,
  now = new Date(),
  today = toDateStringUTC(now),
  capture = async () => {},
  dryRun = false,
  log = () => {},
  warn = () => {},
}) {
  if (!Array.isArray(days) || days.length === 0) {
    throw new Error('Backfill requires at least one day')
  }

  const ordered = [...days].sort((lhs, rhs) => String(lhs.date).localeCompare(String(rhs.date)))
  for (let i = 0; i < ordered.length; i += 1) {
    const day = ordered[i]
    if (!ISO_DATE.test(day?.date)) {
      throw new Error(`Backfill date ${day?.date} is not YYYY-MM-DD`)
    }
    if (day.date > today) {
      throw new Error(`Backfill date ${day.date} is after today ${today}`)
    }
    if (i > 0 && ordered[i - 1].date === day.date) {
      throw new Error(`Backfill lists ${day.date} twice`)
    }
    if (day.kind === 'recovery') {
      validateSnapshotCoverage({
        date: day.date,
        base: 'eur',
        rates: normalizeRates(day.rates),
        coverage: day.coverage,
      })
    } else {
      assertSavedDayReadable(day)
    }
  }

  const { archive, manifest: baselineManifest, manifestEtag, yearEtags } = await loadCompactArchive(store)
  const existingDates = new Set(archive.listDates())
  const carriedRecords = new Map(archive.listDates().map((date) => [date, archive.loadRecord(date)]))
  const priorLatestDate = baselineManifest?.latestDate ?? null

  const skippedDates = []
  const applied = []
  const touchedYears = new Set()

  for (const day of ordered) {
    if (existingDates.has(day.date)) {
      skippedDates.push(day.date)
      continue
    }

    if (day.kind === 'recovery') {
      const rates = normalizeRates(day.rates)
      const sha256 = await computeSnapshotSha256({
        date: day.date,
        base: 'eur',
        rates,
        coverage: day.coverage,
      })
      const snapshotObject = {
        schemaVersion: COMPACT_SCHEMA_VERSION,
        date: day.date,
        base: 'eur',
        rates,
        coverage: day.coverage,
        sha256,
      }
      archive.save(day.date, rates, { coverage: day.coverage, sha256 })
      applied.push({
        date: day.date,
        kind: 'recovery',
        sha256,
        snapshotObject,
        snapshotText: JSON.stringify(snapshotObject),
        reconciliation: null,
        generatedAt: day.generatedAt instanceof Date ? day.generatedAt.toISOString() : now.toISOString(),
      })
      touchedYears.add(day.date.slice(0, 4))
      existingDates.add(day.date)
      continue
    }

    const savedFetch = createSavedUpstreamFetchJson(day)
    const priorDate = archive.listDates().filter((date) => date < day.date).at(-1) ?? null
    const priorApplied = applied.find((item) => item.date === priorDate)
    const priorStoredDoc = !priorApplied && priorDate ? await store.readSnapshot(priorDate).catch(() => null) : null
    const priorPublishedSource = priorApplied
      ? priorApplied.snapshotObject.publishedSource ?? null
      : priorStoredDoc?.publishedSource ?? null
    const sameSourceAsPrior = priorPublishedSource === FRANKFURTER_SOURCE_ID
    const { rates, reconciliation } = await fetchReconciledRates({
      publishDate: day.date,
      now: day.generatedAt,
      archive,
      fetchJson: savedFetch,
      capture,
      warn,
      log,
      priorQuarantinedStreaks: priorApplied
        ? (sameSourceAsPrior ? extractQuarantinedStreaks(priorApplied.snapshotObject) : {})
        : (!priorDate ? {} : !priorStoredDoc ? null : (sameSourceAsPrior ? extractQuarantinedStreaks(priorStoredDoc) : {})),
      priorPublishedSource,
      knownCurrencies: sameSourceAsPrior
        ? (baselineManifest?.activeCurrencies ?? baselineManifest?.supportedCurrencies ?? [])
        : APP_PICKER_CURRENCIES,
    })
    const publicationDate = resolveArchiveDateForPublish({ publishDate: day.date, reconciliation })
    const normalizedRates = normalizeRates(rates)
    const sha256 = await computeSnapshotSha256({
      date: publicationDate,
      base: 'eur',
      rates: normalizedRates,
    })
    const snapshotObject = {
      schemaVersion: COMPACT_SCHEMA_VERSION,
      date: publicationDate,
      base: 'eur',
      rates: normalizedRates,
      sha256,
      publishedSource: reconciliation.publishedSource,
      upstreamDate: reconciliation.upstreamDate ?? publicationDate,
      stale: reconciliation.stale,
      sources: reconciliation.sources,
      agreement: reconciliation.agreement ?? null,
      trustedCurrencyBaseline: reconciliation.trustedCurrencyBaseline,
      ...(reconciliation.quarantinedAnomalies?.length
        ? {
          quarantinedAnomalies: reconciliation.quarantinedAnomalies,
          ...(reconciliation.quarantinedStreaks && Object.keys(reconciliation.quarantinedStreaks).length > 0
            ? { quarantinedStreaks: reconciliation.quarantinedStreaks }
            : {}),
        }
        : {}),
    }
    archive.save(publicationDate, normalizedRates, { sha256 })
    applied.push({
      date: publicationDate,
      kind: 'saved_upstream',
      sha256,
      snapshotObject,
      snapshotText: JSON.stringify(snapshotObject),
      reconciliation,
      generatedAt: day.generatedAt.toISOString(),
    })
    touchedYears.add(publicationDate.slice(0, 4))
    existingDates.add(publicationDate)
  }

  if (applied.length === 0) {
    // Self-heal derived aliases if a prior backfill committed archive-manifest.json
    // but crashed before finishing unversioned year aliases / meta.json / latest.json.
    if (!dryRun && baselineManifest?.latestDate && !(await isAlreadyPublishedToday({ store, manifest: baselineManifest, publishDate: baselineManifest.latestDate }))) {
      const healedPkg = await healDerivedAliases({ store, archive, manifest: baselineManifest, now })
      if (healedPkg) {
        return {
          status: 'published',
          appliedDates: [],
          skippedDates,
          touchedYears: healedPkg.touchedYears,
          advancedLatest: true,
          latestDate: baselineManifest.latestDate,
          sha256: healedPkg.latestSha256,
        }
      }
    }
    return {
      status: 'already_published',
      appliedDates: [],
      skippedDates,
      touchedYears: [],
      advancedLatest: false,
    }
  }

  const allDatesAfter = archive.listDates()
  const effectiveLatestDate = allDatesAfter[allDatesAfter.length - 1]
  const advancedLatest = priorLatestDate === null || effectiveLatestDate > priorLatestDate
  const prunedDates = archive.prune({ retentionDays: SNAPSHOT_RETENTION_DAYS, latestDate: effectiveLatestDate })
  for (const prunedDate of prunedDates) {
    touchedYears.add(prunedDate.slice(0, 4))
  }

  const archiveSnapshots = archive.loadAll({ latestDate: effectiveLatestDate })
  assertArchiveCarried({ carriedRecords, archiveSnapshots, publicationDate: effectiveLatestDate })

  const latestRecord = archive.loadRecord(effectiveLatestDate)
  const latestApplied = applied.find((item) => item.date === effectiveLatestDate) ?? null
  const generatedAt = latestApplied?.generatedAt ?? now.toISOString()

  const pkg = await buildCompactPackage({
    dateToday: effectiveLatestDate,
    latestRates: latestRecord.rates,
    archiveSnapshots,
    reconciliation: latestApplied?.reconciliation ?? null,
    quarantinedStreaks: latestApplied
      ? latestApplied.reconciliation?.quarantinedStreaks
      : (await store.readSnapshot(effectiveLatestDate))?.quarantinedStreaks,
    generatedAt,
    touchedYears: [...touchedYears],
    previousSupportedCurrencies: baselineManifest?.supportedCurrencies ?? [],
  })

  // Validate latest snapshot if advancing, or validate every applied day's invariants.
  for (const item of applied) {
    const priorForDay = archive.listDates().filter((d) => d < item.date).at(-1) ?? null
    const priorSnap = priorForDay ? archive.loadRecord(priorForDay) : null
    if (item.kind === 'saved_upstream' && priorSnap) {
      const { gross } = computeRateSanity(item.snapshotObject.rates, priorSnap.rates)
      ensure(
        gross.length === 0,
        `backfill ${item.date}: rate-sanity refused >2x jump vs ${priorSnap.date}`
      )
    }
  }

  if (dryRun) {
    return {
      status: 'dry_run',
      appliedDates: applied.map((item) => item.date),
      skippedDates,
      touchedYears: pkg.touchedYears,
      advancedLatest,
      latestDate: effectiveLatestDate,
      objectCount: applied.length + 2 * pkg.touchedYears.length + (advancedLatest ? 2 : 1) + 1,
    }
  }

  // Linearizable commit: immutable daily snapshots + immutable content-addressed
  // year bundles -> CAS manifest commit -> derived aliases (year -> meta -> latest LAST).
  for (const item of applied) {
    await store.putSnapshotImmutable(item.date, item.snapshotText, item.sha256)
  }
  for (const year of pkg.touchedYears) {
    await store.putYearImmutable(year, pkg.yearTexts.get(year), pkg.yearDigests[year])
  }
  await store.commitManifest(pkg.manifestText, {
    expectedEtag: manifestEtag,
    sha256: pkg.manifestSha256,
  })
  for (const year of pkg.touchedYears) {
    await store.putYear(year, pkg.yearTexts.get(year), pkg.yearDigests[year])
  }
  await store.putMeta(pkg.metaText, pkg.metaSha256)
  if (advancedLatest) {
    await store.putLatest(pkg.latestText, pkg.latestSha256)
  }

  return {
    status: 'published',
    appliedDates: applied.map((item) => item.date),
    skippedDates,
    touchedYears: pkg.touchedYears,
    advancedLatest,
    latestDate: effectiveLatestDate,
    sha256: pkg.latestSha256,
  }
}

/**
 * Deterministic zero-downtime migration from the legacy Cloudflare Pages
 * fork layout (`resplit-currency-api.pages.dev`) into the canonical compact R2
 * store (`resplit-fx-archive`).
 *
 * Verifies 0-ULP bit-exact cross-rate parity against legacy `latest/usd.json`
 * (when present) before committing `archive-manifest.json` last.
 */
export async function migrateLegacyPagesToCompactStore({
  legacyBaseUrl,
  fetchImpl = fetch,
  store,
  now = new Date(),
  dryRun = false,
  verifyLegacyLatestParity = true,
  log = () => {},
}) {
  const base = String(legacyBaseUrl || '').replace(/\/+$/, '')
  const fetchJson = createFetchJson(fetchImpl)

  const legacyManifest = await fetchJson(`${base}/archive-manifest.min.json`, 30_000)
  if (!isPlainObject(legacyManifest) || !Array.isArray(legacyManifest.availableDates) || legacyManifest.availableDates.length === 0) {
    throw new Error('Legacy Pages archive-manifest.min.json is missing or empty')
  }

  const years = [...new Set(legacyManifest.availableDates.map((d) => String(d).slice(0, 4)))].sort()
  const snapshots = []
  for (const year of years) {
    const yearPayload = await fetchJson(`${base}/archive-years/${year}.min.json`, 30_000)
    if (!isPlainObject(yearPayload) || yearPayload.base !== 'eur' || !Array.isArray(yearPayload.snapshots)) {
      throw new Error(`Legacy archive-years/${year}.min.json is malformed`)
    }
    for (const snap of yearPayload.snapshots) {
      const parsed = parseArchiveRecord(snap?.date, { base: 'eur', ...snap })
      if (!parsed) {
        throw new Error(`Legacy archive snapshot ${snap?.date} is invalid`)
      }
      snapshots.push(parsed)
    }
  }
  snapshots.sort((lhs, rhs) => lhs.date.localeCompare(rhs.date))
  const latestSnapshot = snapshots[snapshots.length - 1]
  ensure(
    latestSnapshot.date === legacyManifest.latestDate,
    `Legacy archive latest snapshot ${latestSnapshot.date} != manifest latestDate ${legacyManifest.latestDate}`
  )

  // Preserve reconciliation / quarantine streaks from latest legacy base-rates if present.
  let latestBaseRates = null
  try {
    latestBaseRates = await fetchJson(`${base}/snapshots/base-rates.min.json`, 15_000)
  } catch {
    latestBaseRates = null
  }
  const reconciliation = latestBaseRates && latestBaseRates.date === latestSnapshot.date && latestBaseRates.publishedSource
    ? {
      publishedSource: latestBaseRates.publishedSource,
      stale: Boolean(latestBaseRates.stale),
      sources: Array.isArray(latestBaseRates.sources) ? latestBaseRates.sources : [],
      agreement: latestBaseRates.agreement ?? null,
      trustedCurrencyBaseline: latestBaseRates.trustedCurrencyBaseline ?? null,
      quarantinedAnomalies: Array.isArray(latestBaseRates.quarantinedAnomalies) ? latestBaseRates.quarantinedAnomalies : [],
      quarantinedStreaks: latestBaseRates.quarantinedStreaks ?? {},
    }
    : null

  // Verify 0-ULP bit-exact parity against legacy precomputed `latest/usd.json`.
  let verifiedParityPairs = 0
  if (verifyLegacyLatestParity) {
    const legacyUsd = await fetchJson(`${base}/latest/usd.json`, 15_000)
    ensure(legacyUsd?.date === latestSnapshot.date, `Legacy latest/usd.json date mismatch (${legacyUsd?.date} != ${latestSnapshot.date})`)
    for (const [toCode, legacyRate] of Object.entries(legacyUsd.rates || {})) {
      const edgeRate = computeExactCrossRate(latestSnapshot.rates, 'usd', toCode)
      if (!Object.is(edgeRate, legacyRate)) {
        throw new Error(`0-ULP parity check failed for USD->${toCode.toUpperCase()}: edge=${edgeRate} legacy=${legacyRate}`)
      }
      verifiedParityPairs += 1
    }
  }

  const pkg = await buildCompactPackage({
    dateToday: latestSnapshot.date,
    latestRates: latestSnapshot.rates,
    archiveSnapshots: snapshots,
    reconciliation,
    generatedAt: legacyManifest.generatedAt || now.toISOString(),
  })

  if (dryRun) {
    return {
      status: 'dry_run',
      latestDate: latestSnapshot.date,
      snapshotCount: snapshots.length,
      yearCount: pkg.yearTexts.size,
      verifiedParityPairs,
      totalBytes: pkg.totalBytes,
      sha256: pkg.latestSha256,
    }
  }

  const existingManifest = await store.readManifest()
  const manifestEtag = existingManifest?.etag ?? null

  // Write every immutable daily snapshot first.
  for (const snap of snapshots) {
    const sha256 = pkg.snapshotDigests[snap.date]
    const body = snap.date === latestSnapshot.date
      ? pkg.snapshotText
      : JSON.stringify({
        schemaVersion: COMPACT_SCHEMA_VERSION,
        date: snap.date,
        base: 'eur',
        rates: snap.rates,
        ...(snap.coverage ? { coverage: snap.coverage } : {}),
        sha256,
      })
    await store.putSnapshotImmutable(snap.date, body, sha256)
  }
  for (const [year, yearText] of pkg.yearTexts.entries()) {
    await store.putYearImmutable(year, yearText, pkg.yearDigests[year])
  }
  await store.commitManifest(pkg.manifestText, {
    expectedEtag: manifestEtag,
    sha256: pkg.manifestSha256,
  })
  for (const [year, yearText] of pkg.yearTexts.entries()) {
    await store.putYear(year, yearText, pkg.yearDigests[year])
  }
  await store.putMeta(pkg.metaText, pkg.metaSha256)
  await store.putLatest(pkg.latestText, pkg.latestSha256)

  log(`Migrated ${snapshots.length} snapshots (${pkg.yearTexts.size} years, ${verifiedParityPairs} 0-ULP parity pairs) to compact R2 store`)
  return {
    status: 'migrated',
    latestDate: latestSnapshot.date,
    snapshotCount: snapshots.length,
    yearCount: pkg.yearTexts.size,
    verifiedParityPairs,
    totalBytes: pkg.totalBytes,
    sha256: pkg.latestSha256,
  }
}

export function assertSavedDayReadable(day) {
  if (!(day?.generatedAt instanceof Date) || Number.isNaN(day.generatedAt.getTime())) {
    throw new Error(`Backfill day ${day?.date} has no valid generatedAt`)
  }
  const parse = (name, text, parser) => {
    if (typeof text !== 'string' || text.trim().length === 0) {
      throw new Error(`${day.date}: saved ${name} is missing or empty; refusing backfill`)
    }
    try {
      parser(JSON.parse(text))
    } catch (error) {
      throw new Error(`${day.date}: saved ${name} is unreadable (${error.message}); refusing backfill`)
    }
  }
  parse('frankfurter.json', day.frankfurterText, parseFrankfurterSnapshot)
  if (typeof day.erApiText === 'string' && day.erApiText.trim().length > 0) {
    parse('er-api.json', day.erApiText, parseErApiSnapshot)
  }
}

function createSavedUpstreamFetchJson(day) {
  const saved = new Map([
    [FRANKFURTER_URL, day.frankfurterText],
  ])
  if (typeof day.erApiText === 'string' && day.erApiText.trim().length > 0) {
    saved.set(ER_API_URL, day.erApiText)
  }
  return async (url) => {
    if (!saved.has(url)) {
      throw new Error(`Unexpected network URL during offline backfill: ${url}`)
    }
    return JSON.parse(saved.get(url))
  }
}

function validateTrustedCurrencyBaseline({
  baseline,
  withheld,
  candidateRates,
  snapshotDate,
  publishedSource = FRANKFURTER_SOURCE_ID,
  priorSnapshot,
  priorDate,
  sameDayCommittedSnapshot,
}) {
  ensure(
    baseline && typeof baseline === 'object' && !Array.isArray(baseline),
    'trusted currency baseline metadata missing'
  )
  ensure(Array.isArray(baseline.sources), 'trusted currency baseline sources missing')
  ensure(Array.isArray(baseline.currencyCodes), 'trusted currency baseline codes missing')

  const allowedKinds = new Set(['latest_prior_archive', 'same_day_committed_archive'])
  const seenKinds = new Set()
  const sourceCodes = []
  for (const source of baseline.sources) {
    ensure(allowedKinds.has(source?.kind), `trusted currency baseline source kind invalid: ${source?.kind}`)
    ensure(!seenKinds.has(source.kind), `trusted currency baseline source duplicated: ${source.kind}`)
    seenKinds.add(source.kind)
    ensure(isIsoDate(source.date), `trusted currency baseline source date invalid: ${source.date}`)
    const normalizedCodes = normalizeCurrencyCodeList(source.currencyCodes)
    ensure(
      normalizedCodes !== null && arraysEqual(source.currencyCodes, normalizedCodes),
      `trusted currency baseline ${source.kind} codes must be sorted, unique lowercase strings`
    )
    sourceCodes.push(...normalizedCodes)
  }

  const normalizedBaselineCodes = normalizeCurrencyCodeList(baseline.currencyCodes)
  ensure(
    normalizedBaselineCodes !== null && arraysEqual(baseline.currencyCodes, normalizedBaselineCodes),
    'trusted currency baseline codes must be sorted, unique lowercase strings'
  )
  const expectedUnion = [...new Set([...APP_PICKER_CURRENCIES, ...sourceCodes])].sort((left, right) => left.localeCompare(right))
  ensure(
    arraysEqual(normalizedBaselineCodes, expectedUnion),
    'trusted currency baseline codes must equal the union of picker and source codes'
  )

  const pickerSet = new Set(APP_PICKER_CURRENCIES)
  const priorSource = baseline.sources.find((source) => source.kind === 'latest_prior_archive')
  if (priorDate) {
    ensure(priorSource?.date === priorDate, `trusted currency baseline must identify latest prior archive ${priorDate}`)
    const allPriorCodes = snapshotCurrencyCodes(priorSnapshot)
    const sameSource = (priorSnapshot?.publishedSource ?? null) === publishedSource
    const expectedPriorCodes = sameSource
      ? allPriorCodes
      : allPriorCodes.filter((code) => pickerSet.has(code))
    ensure(
      arraysEqual(priorSource.currencyCodes, expectedPriorCodes),
      `trusted currency baseline metadata must contain all latest prior archive codes from ${priorDate}`
    )
  } else {
    ensure(!priorSource, 'trusted currency baseline names a prior archive when none exists')
  }

  const sameDaySource = baseline.sources.find((source) => source.kind === 'same_day_committed_archive')
  if (sameDayCommittedSnapshot) {
    ensure(
      sameDaySource?.date === snapshotDate,
      `trusted currency baseline must identify committed same-day archive ${snapshotDate}`
    )
    const allSameDayCodes = Object.keys(sameDayCommittedSnapshot.rates)
      .map((code) => code.toLowerCase())
      .sort((left, right) => left.localeCompare(right))
    const sameSource = (sameDayCommittedSnapshot?.publishedSource ?? null) === publishedSource
    const expectedSameDayCodes = sameSource
      ? allSameDayCodes
      : allSameDayCodes.filter((code) => pickerSet.has(code))
    ensure(
      arraysEqual(sameDaySource.currencyCodes, expectedSameDayCodes),
      `trusted currency baseline metadata must exactly match committed same-day archive codes from ${snapshotDate}`
    )
  } else {
    ensure(
      !sameDaySource,
      `trusted currency baseline names a committed same-day archive when none exists for ${snapshotDate}`
    )
  }

  const baselineRates = Object.fromEntries(normalizedBaselineCodes.map((code) => [code, 1]))
  const missingCodes = findMissingCurrencyCodes(candidateRates, baselineRates).filter((code) => !withheld.includes(code))
  ensure(
    missingCodes.length === 0,
    `trusted currency baseline: candidate missing ${missingCodes.length} pre-write trusted ${missingCodes.length === 1 ? 'currency' : 'currencies'}: ${missingCodes.slice(0, 12).join(', ')}`
  )
}

function normalizeCurrencyCodeList(codes) {
  if (!Array.isArray(codes)) return null
  if (codes.some((code) => typeof code !== 'string' || code.length === 0)) return null
  const normalized = codes.map((code) => code.toLowerCase())
  if (new Set(normalized).size !== normalized.length) return null
  return normalized.sort((left, right) => left.localeCompare(right))
}

function ensure(condition, message) {
  if (!condition) throw new Error(message)
}

function arraysEqual(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
  return left.every((value, index) => value === right[index])
}

function isIsoDate(value) {
  return typeof value === 'string' && ISO_DATE.test(value)
}

function pickCode(allCodes, preferred) {
  for (const code of preferred) {
    if (allCodes.includes(code)) return code
  }
  return allCodes[0]
}

function approximatelyEqual(left, right, epsilon) {
  if (!Number.isFinite(left) || !Number.isFinite(right)) return false
  const denom = Math.max(Math.abs(left), Math.abs(right), 1)
  return Math.abs(left - right) / denom <= epsilon
}

function daysBetween(start, end) {
  const startDate = new Date(`${start}T00:00:00Z`)
  const endDate = new Date(`${end}T00:00:00Z`)
  return Math.round((endDate - startDate) / (24 * 60 * 60 * 1000))
}

function enumerateDates(start, end) {
  const dates = []
  const cursor = new Date(`${start}T00:00:00Z`)
  const endDate = new Date(`${end}T00:00:00Z`)
  while (cursor <= endDate) {
    dates.push(cursor.toISOString().slice(0, 10))
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return dates
}

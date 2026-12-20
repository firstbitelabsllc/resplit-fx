// Pure package builder for the Cloudflare daily FX publisher.
//
// Every payload shape, key order, rounding rule and file name here mirrors
// currscript.js (writeArtifacts, writeRootPackageMetadata, buildSnapshotWindow,
// pruneSnapshotArchive, loadAllSnapshotsFromArchive). currscript.js cannot be
// bundled into a Worker (fs-extra, child_process, @sentry/node), so this is a
// port, and tests/fx-publish.test.js proves byte equality against the
// unmodified currscript.js for the same recorded upstream inputs.
import snapshotCoverage from '../../../scripts/lib/snapshot-coverage.js'
import sources from '../../../scripts/lib/sources.js'
import crossRate from '../../../scripts/lib/cross-rate.js'

const { isPlainObject, validateSnapshotCoverage, withheldCodes } = snapshotCoverage
const { computeExactCrossRates } = crossRate
const {
  BASE_SELF_RATE_EPSILON,
  PRIMARY_MIN_CURRENCIES,
  findMissingCurrencyCodes
} = sources

const INDENT = '\t'
export const HISTORY_DAYS = 30
export const SNAPSHOT_RETENTION_DAYS = 400

export function toDateStringUTC(date) {
  return date.toISOString().substring(0, 10)
}

export function dateDaysBeforeUTC(anchorDate, daysBefore) {
  const date = new Date(`${anchorDate}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() - daysBefore)
  return toDateStringUTC(date)
}

/**
 * Partition missing dates in the 30-day history window into newly-opened gaps
 * (dates after the prior published archive's latest date, dates previously
 * present in the carried archive, or any gap on an empty cold-start archive)
 * versus already-known historical gaps carried forward from earlier runs.
 */
export function classifyMissingHistoryDates({
  historyStartDate,
  publicationDate,
  historySnapshots,
  carriedDates = [],
  historyDays = HISTORY_DAYS
}) {
  const presentDates = new Set(historySnapshots.map((snapshot) => snapshot.date))
  const missingDates = []
  for (let offset = historyDays - 1; offset >= 0; offset -= 1) {
    const date = dateDaysBeforeUTC(publicationDate, offset)
    if (date >= historyStartDate && date <= publicationDate && !presentDates.has(date)) {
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

export const toLowerSorted = sources.normalizeRates

// Money path: full IEEE-754 cross-rate division shared with
// currscript.js and worker/src/fx-contract.mjs so latest/{from}.json and
// archive-years/{year}.min.json stay bit-identical for the same date.
export function computeCrossRates(fromRate, rates, fromCode = null) {
  return computeExactCrossRates(fromRate, rates, fromCode)
}

/**
 * Mirrors loadSnapshotRecordFromArchive for one archived record. Returns
 * null for an invalid legacy record (treated as a missing date) and throws for
 * an invalid recovery record, exactly as the file-based loader does.
 */
export function parseArchiveRecord(date, data) {
  if (isPlainObject(data) && Object.hasOwn(data, 'coverage')) {
    validateSnapshotCoverage(data)
    if (data.date !== date) {
      throw new Error(`Recovery snapshot ${date} names ${data.date}, not ${date}`)
    }
    return { date, rates: data.rates, coverage: data.coverage }
  }
  if (
    data?.date !== date ||
    data?.base !== 'eur' ||
    !data?.rates ||
    typeof data.rates !== 'object' ||
    Object.keys(data.rates).length === 0
  ) {
    return null
  }
  return { date, rates: data.rates }
}

/**
 * In-memory stand-in for the snapshot-archive/ directory. Each entry holds the
 * raw stored object for a date, as the JSON file would.
 */
export class SnapshotArchive {
  constructor(entries = []) {
    this.files = new Map()
    for (const [date, data] of entries) this.files.set(date, data)
  }

  listDates() {
    return [...this.files.keys()]
      .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date))
      .sort((lhs, rhs) => lhs.localeCompare(rhs))
  }

  loadRecord(date) {
    if (!this.files.has(date)) return null
    return parseArchiveRecord(date, this.files.get(date))
  }

  loadRates(date) {
    return this.loadRecord(date)?.rates ?? null
  }

  save(date, rates) {
    // fs.writeJsonSync round-trips through JSON text; keep the same value
    // semantics so a later load sees exactly what a file would hold.
    this.files.set(date, JSON.parse(JSON.stringify({ date, base: 'eur', rates })))
  }

  prune({ retentionDays, latestDate = null }) {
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

/**
 * Rebuild the archive from a published package's archive-manifest and
 * archive-years payloads. The two must agree date-for-date or the publisher
 * refuses, because this archive is the only copy carried into the next day.
 */
export function archiveFromPublishedYears({ manifest, yearPayloads }) {
  if (!isPlainObject(manifest) || !Array.isArray(manifest.availableDates)) {
    throw new Error('Published archive manifest has no availableDates')
  }
  const entries = []
  for (const payload of yearPayloads) {
    if (!isPlainObject(payload) || payload.base !== 'eur' || !Array.isArray(payload.snapshots)) {
      throw new Error('Published archive-years payload is malformed')
    }
    for (const snapshot of payload.snapshots) {
      const data = {
        date: snapshot?.date,
        base: 'eur',
        rates: snapshot?.rates,
        ...(snapshot && Object.hasOwn(snapshot, 'coverage') ? { coverage: snapshot.coverage } : {})
      }
      entries.push([snapshot?.date, data])
    }
  }
  const dates = entries.map(([date]) => date)
  const sortedDates = [...dates].sort((lhs, rhs) => String(lhs).localeCompare(String(rhs)))
  const expected = [...manifest.availableDates].sort((lhs, rhs) => lhs.localeCompare(rhs))
  if (new Set(dates).size !== dates.length) {
    throw new Error('Published archive-years payloads repeat a date')
  }
  if (sortedDates.length !== expected.length || sortedDates.some((date, index) => date !== expected[index])) {
    throw new Error(
      `Published archive-years dates (${sortedDates.length}) do not match archive-manifest availableDates (${expected.length})`
    )
  }
  return new SnapshotArchive(entries)
}

/** Mirrors currscript.js buildSnapshotWindow, against the in-memory archive. */
export async function buildSnapshotWindow({
  todayDate,
  latestRates,
  retentionDays,
  archive,
  fetchSnapshot,
  log = () => {}
}) {
  const snapshotsByDate = new Map()
  snapshotsByDate.set(todayDate, latestRates)
  let localHits = 0
  let networkHits = 0

  for (let dayOffset = 1; dayOffset < retentionDays; dayOffset += 1) {
    const date = dateDaysBeforeUTC(todayDate, dayOffset)
    const localSnapshot = archive.loadRates(date)
    if (localSnapshot) {
      snapshotsByDate.set(date, localSnapshot)
      localHits += 1
      continue
    }
    // Nearest earlier complete record in the archive for currency-set continuity.
    const earlierDate = archive.listDates().filter((candidate) => candidate < date).at(-1) ?? null
    const earlierRecord = earlierDate ? archive.loadRecord(earlierDate) : null
    const priorRates = earlierRecord && earlierRecord.coverage?.complete !== false ? earlierRecord.rates : null
    const remoteSnapshot = await fetchSnapshot(date, { priorRates })
    if (remoteSnapshot && Object.keys(remoteSnapshot).length > 0) {
      snapshotsByDate.set(date, remoteSnapshot)
      archive.save(date, remoteSnapshot)
      networkHits += 1
    }
  }

  log(`Snapshot window: ${snapshotsByDate.size} days (${localHits} local, ${networkHits} network)`)
  return Array
    .from(snapshotsByDate.entries())
    .map(([date, rates]) => ({ date, rates }))
    .sort((a, b) => a.date.localeCompare(b.date))
}

/**
 * Validate a historical snapshot body fetched from a dated Pages host before
 * inserting it into the archive. Checks exact body date, EUR base, provenance
 * date, coverage metadata, EUR self-rate, USD presence, minimum currency
 * count, and continuity against any earlier archived day. Never relabels a
 * mismatched day.
 */
export function parseHistoricalSnapshot(expectedDate, data, { priorRates = null, strictEurSelfRate = false } = {}) {
  if (!isPlainObject(data)) return null
  if (data.date !== expectedDate) return null
  if (data.stale === true) return null

  const hasRates = isPlainObject(data.rates)
  const hasEur = isPlainObject(data.eur)
  if (hasRates === hasEur) return null
  const rawRates = hasRates ? data.rates : data.eur
  if (hasRates) {
    if (String(data.base || '').toLowerCase() !== 'eur') return null
  } else if (data.base !== undefined && String(data.base).toLowerCase() !== 'eur') {
    return null
  }

  if (data.publishedSource && Array.isArray(data.sources)) {
    const sourceEntry = data.sources.find((entry) => entry?.source === data.publishedSource)
    if (sourceEntry?.date !== expectedDate) return null
  }

  if (Object.hasOwn(data, 'coverage')) {
    try {
      validateSnapshotCoverage({
        date: data.date,
        base: String(data.base || 'eur').toLowerCase(),
        rates: toLowerSorted(rawRates),
        coverage: data.coverage
      })
    } catch {
      return null
    }
    // Dated-branch gap fill saves only rates without recovery coverage metadata,
    // so never silently strip partial recovery coverage into a complete record.
    if (data.coverage?.complete === false) return null
  }

  const normalized = toLowerSorted(rawRates)
  const rawCount = Object.keys(rawRates).length
  const normalizedCount = Object.keys(normalized).length
  if (normalizedCount !== rawCount || normalizedCount < PRIMARY_MIN_CURRENCIES) return null
  const eurTolerance = strictEurSelfRate ? BASE_SELF_RATE_EPSILON : 0.01
  if (!Number.isFinite(normalized.eur) || Math.abs(normalized.eur - 1) > eurTolerance) return null
  if (!Number.isFinite(normalized.usd) || normalized.usd <= 0) return null
  if (priorRates && findMissingCurrencyCodes(normalized, priorRates).length > 0) return null

  return normalized
}

/**
 * Mirrors currscript.js fetchHistoricalSnapshot (dated Pages branches),
 * refusing any body whose date, base, or coverage does not match `date`.
 */
export function createHistoricalSnapshotFetcher({ fetchJson, pagesHost, warn = () => {} }) {
  return async function fetchHistoricalSnapshot(date, { priorRates = null } = {}) {
    const candidates = [
      `https://${date}.${pagesHost}/snapshots/base-rates.min.json`,
      `https://${date}.${pagesHost}/snapshots/base-rates.json`
    ]
    for (const url of candidates) {
      try {
        const data = await fetchJson(url, 10_000)
        const rates = parseHistoricalSnapshot(date, data, { priorRates })
        if (rates) return rates
        warn(`Refused historical snapshot from dated host for ${date} (date/base/coverage mismatch)`)
      } catch (_) {
      }
    }
    return null
  }
}

function buildCurrencyList(rates) {
  const list = {}
  for (const key of Object.keys(rates).sort()) {
    list[key] = ''
  }
  return list
}

export function buildArchiveYearPayloads(snapshots) {
  const byYear = {}
  for (const snapshot of snapshots) {
    const year = snapshot.date.slice(0, 4)
    byYear[year] ??= { year, base: 'eur', snapshots: [] }
    byYear[year].snapshots.push({
      date: snapshot.date,
      rates: snapshot.rates,
      ...(snapshot.coverage ? { coverage: snapshot.coverage } : {})
    })
  }
  for (const payload of Object.values(byYear)) {
    payload.snapshots.sort((lhs, rhs) => lhs.date.localeCompare(rhs.date))
  }
  return byYear
}

export function buildArchiveManifest({ availableDates, latestRates, generatedAt, snapshots = null }) {
  const sortedDates = [...availableDates].sort((lhs, rhs) => lhs.localeCompare(rhs))
  let gapCount = 0
  for (let index = 1; index < sortedDates.length; index += 1) {
    const previous = sortedDates[index - 1]
    const current = sortedDates[index]
    if (!previous || !current) continue
    const previousDate = new Date(`${previous}T00:00:00Z`)
    const currentDate = new Date(`${current}T00:00:00Z`)
    const diffDays = Math.round((currentDate - previousDate) / (24 * 60 * 60 * 1000))
    if (diffDays > 1) {
      gapCount += diffDays - 1
    }
  }
  const supportedCurrencies = Object.keys(latestRates).sort()
  return {
    generatedAt,
    base: 'eur',
    earliestDate: sortedDates[0] ?? null,
    latestDate: sortedDates[sortedDates.length - 1] ?? null,
    availableDates: sortedDates,
    gapCount,
    supportedCurrencies,
    ...(snapshots ? { incompleteDates: buildIncompleteDates(snapshots, supportedCurrencies) } : {})
  }
}

function buildIncompleteDates(snapshots, supportedCurrencies) {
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
        partialRecovery: snapshot.coverage?.complete === false
      }
    })
    .filter(Boolean)
    .sort((lhs, rhs) => lhs.date.localeCompare(rhs.date))
}

function jsonPair(relativePath, payload) {
  const base = relativePath.replace(/\.json$/, '')
  return [
    [`${base}.json`, JSON.stringify(payload, null, INDENT)],
    [`${base}.min.json`, JSON.stringify(payload)]
  ]
}

/**
 * Yield every published file as [relativePath, text]. Deterministic for the
 * same inputs, so callers can render twice (hash, then upload) without holding
 * the whole ~43 MB package in Worker memory.
 */
export function * generatePackageFiles({
  dateToday,
  latestRates,
  archiveSnapshots,
  historySnapshots,
  reconciliation = null,
  generatedAt,
  countryJsonText,
  skeletonPackage,
  include = () => true
}) {
  const currencyList = buildCurrencyList(latestRates)
  if (include('currencies.json')) yield * jsonPair('currencies.json', currencyList)

  if (include('snapshots/base-rates.json')) {
    const snapshotPayload = {
      date: dateToday,
      base: 'eur',
      rates: latestRates,
      ...(reconciliation
        ? {
          publishedSource: reconciliation.publishedSource,
          stale: reconciliation.stale,
          sources: reconciliation.sources,
          agreement: reconciliation.agreement,
          trustedCurrencyBaseline: reconciliation.trustedCurrencyBaseline,
          ...(reconciliation.quarantinedAnomalies?.length
            ? {
              quarantinedAnomalies: reconciliation.quarantinedAnomalies,
              ...(reconciliation.quarantinedStreaks && Object.keys(reconciliation.quarantinedStreaks).length > 0
                ? { quarantinedStreaks: reconciliation.quarantinedStreaks }
                : {})
            }
            : {})
        }
        : {})
    }
    yield * jsonPair('snapshots/base-rates.json', snapshotPayload)
  }

  const archiveManifest = buildArchiveManifest({
    availableDates: archiveSnapshots.map((snapshot) => snapshot.date),
    latestRates,
    snapshots: archiveSnapshots,
    generatedAt
  })

  if (include('meta.json')) {
    const metaPayload = {
      generatedAt,
      latestDate: dateToday,
      currencyCount: Object.keys(latestRates).length,
      historyDays: HISTORY_DAYS,
      availableSnapshotDates: archiveSnapshots.map((snapshot) => snapshot.date),
      availableHistoryDates: historySnapshots.map((snapshot) => snapshot.date),
      archiveMode: 'immutable',
      archiveEarliestDate: archiveManifest.earliestDate,
      archiveLatestDate: archiveManifest.latestDate,
      archiveGapCount: archiveManifest.gapCount,
      archiveIncompleteDateCount: archiveManifest.incompleteDates.length,
      sources: reconciliation ? reconciliation.sources.map((source) => source.source) : ['er-api'],
      crossSource: reconciliation
        ? {
          publishedSource: reconciliation.publishedSource,
          stale: reconciliation.stale,
          intersectionCount: reconciliation.agreement ? reconciliation.agreement.intersectionCount : 0,
          maxRelDiff: reconciliation.agreement ? reconciliation.agreement.maxRelDiff : 0,
          secondaryLagged: reconciliation.agreement ? reconciliation.agreement.secondaryLagged : false
        }
        : null
    }
    yield * jsonPair('meta.json', metaPayload)
  }
  if (include('archive-manifest.json')) yield * jsonPair('archive-manifest.json', archiveManifest)

  for (const snapshot of archiveSnapshots) {
    const relativePath = `archive/${snapshot.date}.json`
    if (!include(relativePath)) continue
    yield * jsonPair(relativePath, {
      date: snapshot.date,
      base: 'eur',
      rates: snapshot.rates,
      ...(snapshot.coverage ? { coverage: snapshot.coverage } : {})
    })
  }

  for (const [year, yearPayload] of Object.entries(buildArchiveYearPayloads(archiveSnapshots))) {
    const relativePath = `archive-years/${year}.json`
    if (include(relativePath)) yield * jsonPair(relativePath, yearPayload)
  }

  for (const [fromCode, fromRate] of Object.entries(latestRates)) {
    const relativePath = `latest/${fromCode}.json`
    if (!include(relativePath)) continue
    yield * jsonPair(relativePath, {
      date: dateToday,
      from: fromCode,
      rates: computeCrossRates(fromRate, latestRates, fromCode)
    })
  }

  for (const fromCode of Object.keys(latestRates).sort()) {
    const relativePath = `history/30d/${fromCode}.json`
    if (!include(relativePath)) continue
    const points = historySnapshots.map((snapshot) => {
      const fromRate = snapshot.rates[fromCode]
      if (!Number.isFinite(fromRate) || fromRate <= 0) {
        return null
      }
      return { date: snapshot.date, rates: computeCrossRates(fromRate, snapshot.rates, fromCode) }
    })
      .filter(Boolean)
    yield * jsonPair(relativePath, { from: fromCode, windowDays: HISTORY_DAYS, points })
  }

  if (include('package.json')) {
    const pkg = { ...skeletonPackage, version: dateToday.replaceAll('-', '.') }
    yield ['package.json', JSON.stringify(pkg, null, INDENT)]
  }
  if (include('index.js')) yield ['index.js', '']
  if (include('country.json')) yield ['country.json', countryJsonText]
}

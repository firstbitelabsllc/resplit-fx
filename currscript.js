const fs = require('fs-extra')
const { execFileSync } = require('child_process')
const os = require('os')
const path = require('path')
const {
  captureIssue,
  runMonitoredScript
} = require('./scripts/sentry-monitoring')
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
  normalizeRates: toLowerSorted
} = require('./scripts/lib/sources')
const {
  isPlainObject,
  snapshotCurrencyCodes,
  validateSnapshotCoverage,
  withheldCodes
} = require('./scripts/lib/snapshot-coverage')
const {
  computeExactCrossRates
} = require('./scripts/lib/cross-rate')

const indent = '\t'
const historyDays = 30
// ~13 months of daily snapshots so receipts up to a year old still resolve
// historical rates through the canonical quote/history contract.
const snapshotRetentionDays = 400
const rootDir = path.join(__dirname, 'package')
const snapshotArchiveDir = path.join(__dirname, 'snapshot-archive')

if (require.main === module) {
  runMonitoredScript('currency_publish', main, {
    workflow: 'daily_publish',
    failureSignal: 'currency_publish_failed'
  }).catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
}

async function main() {
  const dateToday = resolvePublishDate()
  const { rates: latestRates, reconciliation } = await fetchReconciledRates({ publishDate: dateToday })
  if (!latestRates || Object.keys(latestRates).length === 0) {
    throw new Error('Failed to fetch currency rates from source')
  }
  const publicationDate = resolveArchiveDateForPublish({
    publishDate: dateToday,
    reconciliation
  })

  console.log(
    `Fetched ${Object.keys(latestRates).length} currencies for ${publicationDate} (source=${reconciliation.publishedSource})`
  )

  const carriedDates = new Set(loadAllSnapshotsFromArchive().map((snapshot) => snapshot.date))
  saveSnapshotToArchive(publicationDate, latestRates)
  pruneSnapshotArchive({
    retentionDays: snapshotRetentionDays,
    latestDate: publicationDate
  })

  const recentSnapshots = await buildSnapshotWindow({
    todayDate: publicationDate,
    latestRates,
    retentionDays: snapshotRetentionDays
  })
  const archiveSnapshots = loadAllSnapshotsFromArchive({ latestDate: publicationDate })
  const historyStartDate = dateDaysBeforeUTC(publicationDate, historyDays - 1)
  const historySnapshots = recentSnapshots.filter((snapshot) => {
    return snapshot.date >= historyStartDate && snapshot.date <= publicationDate
  })

  if (historySnapshots.length < historyDays) {
    const presentDates = new Set(historySnapshots.map((snapshot) => snapshot.date))
    const missingDates = []
    for (let offset = historyDays - 1; offset >= 0; offset -= 1) {
      const date = dateDaysBeforeUTC(publicationDate, offset)
      if (date >= historyStartDate && date <= publicationDate && !presentDates.has(date)) {
        missingDates.push(date)
      }
    }
    let latestCarriedDate = null
    for (const date of carriedDates) {
      if (date < publicationDate && (latestCarriedDate === null || date > latestCarriedDate)) {
        latestCarriedDate = date
      }
    }
    const newMissingDates = missingDates.filter(
      (date) => latestCarriedDate === null || date > latestCarriedDate || carriedDates.has(date)
    )
    const carriedMissingDates = missingDates.filter((date) => !newMissingDates.includes(date))
    const message =
      `History/30d calendar window incomplete: got ${historySnapshots.length}/${historyDays} snapshots for ${historyStartDate}..${publicationDate}` +
      (missingDates.length > 0 ? ` (missing: ${missingDates.join(', ')})` : '')
    if (newMissingDates.length > 0) {
      const error = new Error(message)
      await captureIssue({
        signal: 'history_window_shorter_than_30_days',
        error,
        context: {
          workflow: 'daily_publish',
          latest_date: publicationDate,
          history_start_date: historyStartDate,
          available_history_days: historySnapshots.length,
          required_history_days: historyDays,
          missing_dates: missingDates,
          new_missing_dates: newMissingDates,
          carried_missing_dates: carriedMissingDates
        }
      })
    }
    console.warn(message)
  }

  promoteBuildOutput({
    destinationRoot: rootDir,
    backupRoot: path.join(__dirname, `.package-backup-${process.pid}-${Date.now()}`),
    build: (root) => {
      writeArtifacts({
        root,
        dateToday: publicationDate,
        latestRates,
        archiveSnapshots,
        historySnapshots,
        reconciliation
      })
      writeRootPackageMetadata({ root, dateToday: publicationDate })
      fs.copyFileSync(path.join(__dirname, 'country.json'), path.join(root, 'country.json'))
    }
  })

  console.log(`Generated unversioned files in ${rootDir}`)
}

function promoteBuildOutput({
  destinationRoot,
  backupRoot,
  stagingRoot = path.join(
    os.tmpdir(),
    `.package-staging-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  ),
  build,
  pathExists = fs.existsSync,
  ensureDir = fs.mkdirpSync,
  moveDir = (source, destination) => fs.moveSync(source, destination, { overwrite: false }),
  removeDir = fs.removeSync,
  warn = console.warn
}) {
  let destinationBackedUp = false
  let promoted = false
  let promotionError = null

  try {
    ensureDir(stagingRoot)
    build(stagingRoot)

    if (pathExists(destinationRoot)) {
      moveDir(destinationRoot, backupRoot)
      destinationBackedUp = true
    }

    moveDir(stagingRoot, destinationRoot)
    promoted = true
  } catch (error) {
    promotionError = error
  }

  if (promotionError) {
    bestEffortRemoveDir({
      dirPath: stagingRoot,
      pathExists,
      removeDir,
      warn
    })

    if (destinationBackedUp) {
      const destinationCleared = bestEffortRemoveDir({
        dirPath: destinationRoot,
        pathExists,
        removeDir,
        warn
      })

      if (!destinationCleared && pathExists(destinationRoot)) {
        const restoreError = new Error(
          `Failed to restore ${destinationRoot} after promotion error: cleanup failed while handling ${promotionError.message}`
        )
        restoreError.cause = promotionError
        throw restoreError
      }

      if (pathExists(backupRoot)) {
        try {
          moveDir(backupRoot, destinationRoot)
          destinationBackedUp = false
        } catch (error) {
          const restoreError = new Error(
            `Failed to restore ${destinationRoot} after promotion error (${promotionError.message}): ${error.message}`
          )
          restoreError.cause = promotionError
          restoreError.restoreFailure = error
          throw restoreError
        }
      }
    }

    throw promotionError
  }

  if (promoted && destinationBackedUp) {
    const backupRemoved = bestEffortRemoveDir({
      dirPath: backupRoot,
      pathExists,
      removeDir,
      warn
    })

    if (!backupRemoved && pathExists(backupRoot)) {
      throw new Error(`Promoted ${destinationRoot}, but failed to remove backup ${backupRoot}`)
    }
  }
}

function bestEffortRemoveDir({
  dirPath,
  pathExists = fs.existsSync,
  removeDir = fs.removeSync,
  warn = console.warn,
  attempts = 3
}) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (!pathExists(dirPath)) {
      return true
    }

    try {
      removeDir(dirPath)
      return true
    } catch (error) {
      const isTransient = ['EBUSY', 'EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error?.code)
      if (!isTransient || attempt === attempts) {
        warn(`Skipped cleanup for ${dirPath}: ${error.message}`)
        return false
      }
    }
  }

  return false
}

function writeRootPackageMetadata({ root, dateToday }) {
  const semverDate = dateToday.replaceAll('-', '.')
  const pkg = fs.readJsonSync(path.join(__dirname, 'skeleton-package.json'))
  pkg.version = semverDate
  writeJsonFile(path.join(root, 'package.json'), pkg, true)
  writeTextFile(path.join(root, 'index.js'), '')
}

function writeTextFile(filePath, contents) {
  fs.mkdirpSync(path.dirname(filePath))
  fs.writeFileSync(filePath, contents)
}

function writeJsonFile(filePath, payload, pretty = false) {
  writeTextFile(filePath, JSON.stringify(payload, null, pretty ? indent : undefined))
}

function writeArtifacts({
  root,
  dateToday,
  latestRates,
  archiveSnapshots,
  historySnapshots,
  reconciliation = null
}) {
  const latestDir = path.join(root, 'latest')
  const historyDir = path.join(root, 'history', '30d')
  const snapshotsDir = path.join(root, 'snapshots')
  const archiveDir = path.join(root, 'archive')
  const archiveYearsDir = path.join(root, 'archive-years')
  fs.mkdirpSync(latestDir)
  fs.mkdirpSync(historyDir)
  fs.mkdirpSync(snapshotsDir)
  fs.mkdirpSync(archiveDir)
  fs.mkdirpSync(archiveYearsDir)

  const currencyList = buildCurrencyList(latestRates)
  writeJsonFile(path.join(root, 'currencies.json'), currencyList, true)
  writeJsonFile(path.join(root, 'currencies.min.json'), currencyList)

  const snapshotPayload = {
    date: dateToday,
    base: 'eur',
    rates: latestRates,
    // The full er-api table remains authoritative. Frankfurter contributes only
    // provenance and an independent agreement tripwire.
    ...(reconciliation
      ? {
        publishedSource: reconciliation.publishedSource,
        stale: reconciliation.stale,
        sources: reconciliation.sources,
        agreement: reconciliation.agreement,
        trustedCurrencyBaseline: reconciliation.trustedCurrencyBaseline,
        ...(reconciliation.quarantinedAnomalies?.length
          ? { quarantinedAnomalies: reconciliation.quarantinedAnomalies }
          : {})
      }
      : {})
  }
  writeJsonFile(path.join(snapshotsDir, 'base-rates.json'), snapshotPayload, true)
  writeJsonFile(path.join(snapshotsDir, 'base-rates.min.json'), snapshotPayload)

  const availableArchiveDates = archiveSnapshots.map((snapshot) => snapshot.date)
  const archiveYears = buildArchiveYearPayloads(archiveSnapshots)
  const archiveManifest = buildArchiveManifest({
    availableDates: availableArchiveDates,
    latestRates,
    snapshots: archiveSnapshots,
    generatedAt: new Date().toISOString()
  })

  const metaPayload = {
    generatedAt: new Date().toISOString(),
    latestDate: dateToday,
    currencyCount: Object.keys(latestRates).length,
    historyDays,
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
  writeJsonFile(path.join(root, 'meta.json'), metaPayload, true)
  writeJsonFile(path.join(root, 'meta.min.json'), metaPayload)
  writeJsonFile(path.join(root, 'archive-manifest.json'), archiveManifest, true)
  writeJsonFile(path.join(root, 'archive-manifest.min.json'), archiveManifest)

  for (const snapshot of archiveSnapshots) {
    const payload = {
      date: snapshot.date,
      base: 'eur',
      rates: snapshot.rates,
      ...(snapshot.coverage ? { coverage: snapshot.coverage } : {})
    }
    writeJsonFile(path.join(archiveDir, `${snapshot.date}.json`), payload, true)
    writeJsonFile(path.join(archiveDir, `${snapshot.date}.min.json`), payload)
  }

  for (const [year, yearPayload] of Object.entries(archiveYears)) {
    writeJsonFile(path.join(archiveYearsDir, `${year}.json`), yearPayload, true)
    writeJsonFile(path.join(archiveYearsDir, `${year}.min.json`), yearPayload)
  }

  writeCrossRateFiles({
    outputDir: latestDir,
    fromRates: latestRates,
    outputShape: (fromCode, ratesByTo) => ({
      date: dateToday,
      from: fromCode,
      rates: ratesByTo
    })
  })

  const fromCurrencies = Object.keys(latestRates).sort()
  for (const fromCode of fromCurrencies) {
    const points = historySnapshots.map((snapshot) => {
      const fromRate = snapshot.rates[fromCode]
      if (!Number.isFinite(fromRate) || fromRate <= 0) {
        return null
      }
      const rates = computeCrossRates(fromRate, snapshot.rates, fromCode)
      return { date: snapshot.date, rates }
    })
      .filter(Boolean)

    const payload = {
      from: fromCode,
      windowDays: historyDays,
      points
    }
    writeJsonFile(path.join(historyDir, `${fromCode}.json`), payload, true)
    writeJsonFile(path.join(historyDir, `${fromCode}.min.json`), payload)
  }
}

function writeCrossRateFiles({ outputDir, fromRates, outputShape }) {
  for (const [fromCode, fromRate] of Object.entries(fromRates)) {
    const ratesByTo = computeCrossRates(fromRate, fromRates, fromCode)

    const payload = outputShape(fromCode, ratesByTo)
    writeJsonFile(path.join(outputDir, `${fromCode}.json`), payload, true)
    writeJsonFile(path.join(outputDir, `${fromCode}.min.json`), payload)
  }
}

async function buildSnapshotWindow({
  todayDate,
  latestRates,
  retentionDays,
  loadSnapshot = loadSnapshotFromArchive,
  fetchSnapshot = fetchHistoricalSnapshot,
  saveSnapshot = saveSnapshotToArchive,
  log = console.log
}) {
  const snapshotsByDate = new Map()
  snapshotsByDate.set(todayDate, latestRates)

  let localHits = 0
  let networkHits = 0

  for (let dayOffset = 1; dayOffset < retentionDays; dayOffset += 1) {
    const date = dateDaysBeforeUTC(todayDate, dayOffset)

    const localSnapshot = loadSnapshot(date)
    if (localSnapshot) {
      snapshotsByDate.set(date, localSnapshot)
      localHits += 1
      continue
    }

    const remoteSnapshot = await fetchSnapshot(date)
    if (remoteSnapshot && Object.keys(remoteSnapshot).length > 0) {
      snapshotsByDate.set(date, remoteSnapshot)
      saveSnapshot(date, remoteSnapshot)
      networkHits += 1
    }
  }

  log(`Snapshot window: ${snapshotsByDate.size} days (${localHits} local, ${networkHits} network)`)

  return Array
    .from(snapshotsByDate.entries())
    .map(([date, rates]) => ({ date, rates }))
    .sort((a, b) => a.date.localeCompare(b.date))
}

async function fetchHistoricalSnapshot(date) {
  // Primary: reuse yesterday snapshots from our own dated branch output.
  const candidates = [
    `https://${date}.resplit-currency-api.pages.dev/snapshots/base-rates.min.json`,
    `https://${date}.resplit-currency-api.pages.dev/snapshots/base-rates.json`
  ]

  for (const url of candidates) {
    try {
      const data = await fetchJSON(url, 10_000)
      if (data?.rates && typeof data.rates === 'object') {
        return toLowerSorted(data.rates)
      }
      if (data?.eur && typeof data.eur === 'object') {
        return toLowerSorted(data.eur)
      }
    } catch (_) {
    }
  }

  return null
}

function saveSnapshotToArchive(date, rates) {
  fs.mkdirpSync(snapshotArchiveDir)
  const filePath = path.join(snapshotArchiveDir, `${date}.json`)
  fs.writeJsonSync(filePath, { date, base: 'eur', rates })
}

function listSnapshotArchiveDates({ archiveDir = snapshotArchiveDir } = {}) {
  if (!fs.existsSync(archiveDir)) {
    return []
  }

  return fs.readdirSync(archiveDir)
    .filter((name) => /^\d{4}-\d{2}-\d{2}\.json$/.test(name))
    .map((name) => name.replace(/\.json$/, ''))
    .sort((lhs, rhs) => lhs.localeCompare(rhs))
}

function loadSnapshotFromArchive(date, options) {
  return loadSnapshotRecordFromArchive(date, options)?.rates ?? null
}

// A record carrying `coverage` is a reviewed recovery snapshot. Any invalid
// identity, rates or coverage throws instead of reading as a missing date, which
// the window builder would refetch and overwrite, discarding the recorded
// absence. Legacy records keep the lenient missing-or-invalid -> null contract.
function loadSnapshotRecordFromArchive(date, { archiveDir = snapshotArchiveDir } = {}) {
  const filePath = path.join(archiveDir, `${date}.json`)
  let data
  try {
    data = fs.readJsonSync(filePath)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    // An unreadable existing file is not an absent date. Refuse publication
    // rather than refetching and overwriting a damaged recovery record.
    throw error
  }
  if (isPlainObject(data) && Object.hasOwn(data, 'coverage')) {
    validateSnapshotCoverage(data)
    if (data.date !== date) {
      throw new Error(`Recovery snapshot ${filePath} names ${data.date}, not ${date}`)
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

// Only a complete table may stand in for a publish date's rates.
function loadCompleteSnapshotFromArchive(date, options) {
  const record = loadSnapshotRecordFromArchive(date, options)
  return record && record.coverage?.complete !== false ? record.rates : null
}

function normalizeTrustedSnapshotRates(rates, {
  label,
  minimumCurrencies = PRIMARY_MIN_CURRENCIES
}) {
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
  if (
    !Number.isFinite(normalized.eur) ||
    Math.abs(normalized.eur - 1) > BASE_SELF_RATE_EPSILON
  ) {
    throw new Error(`${label} EUR self-rate must equal 1`)
  }

  return normalized
}

function loadPriorTrustedSnapshotFromArchive({
  publishDate,
  listDates = listSnapshotArchiveDates,
  loadSnapshotRecord = loadSnapshotRecordFromArchive,
  minimumCurrencies = PRIMARY_MIN_CURRENCIES
} = {}) {
  const priorDates = listDates()
    .filter((date) => /^\d{4}-\d{2}-\d{2}$/.test(date) && date < publishDate)
    .sort((left, right) => left.localeCompare(right))
  const date = priorDates[priorDates.length - 1]
  if (!date) return null

  const record = loadSnapshotRecord(date)
  if (!record || Object.keys(record.rates).length === 0) {
    throw new Error(`Latest prior trusted FX snapshot ${date} is missing or invalid`)
  }

  const rates = normalizeTrustedSnapshotRates(record.rates, {
    label: `Latest prior trusted FX snapshot ${date}`,
    minimumCurrencies
  })
  return { date, rates, coverage: record.coverage }
}

function readCommittedArchiveFileFromHead(date) {
  const relativePath = `snapshot-archive/${date}.json`
  try {
    return execFileSync('git', ['show', `HEAD:./${relativePath}`], {
      cwd: __dirname,
      encoding: 'utf8',
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch (error) {
    const stderr = String(error?.stderr || '')
    if (/does not exist in 'HEAD'|exists on disk, but not in 'HEAD'/.test(stderr)) {
      return null
    }
    throw new Error(`Unable to read committed FX snapshot ${date}: ${stderr.trim() || error.message}`)
  }
}

function loadSameDayCommittedSnapshotFromArchive({
  publishDate,
  readCommittedFile = readCommittedArchiveFileFromHead,
  minimumCurrencies = PRIMARY_MIN_CURRENCIES
} = {}) {
  const raw = readCommittedFile(publishDate)
  if (raw === null || raw === undefined) return null

  let data
  try {
    data = typeof raw === 'string' ? JSON.parse(raw) : raw
  } catch (error) {
    throw new Error(`Committed same-day FX snapshot ${publishDate} is invalid JSON: ${error.message}`)
  }

  if (data?.date !== publishDate || data?.base !== 'eur') {
    throw new Error(
      `Committed same-day FX snapshot ${publishDate} has mismatched date or base`
    )
  }

  const rates = normalizeTrustedSnapshotRates(data.rates, {
    label: `Committed same-day FX snapshot ${publishDate}`,
    minimumCurrencies
  })
  return { date: publishDate, rates }
}

function buildTrustedCurrencyBaseline({
  publishDate,
  priorSnapshot,
  sameDayCommittedSnapshot,
  minimumCurrencies = PRIMARY_MIN_CURRENCIES
}) {
  const sources = []

  if (priorSnapshot) {
    if (!(priorSnapshot.date < publishDate)) {
      throw new Error(`Prior trusted FX snapshot ${priorSnapshot.date} is not before ${publishDate}`)
    }
    const rates = normalizeTrustedSnapshotRates(priorSnapshot.rates, {
      label: `Prior trusted FX snapshot ${priorSnapshot.date}`,
      minimumCurrencies
    })
    sources.push({
      kind: 'latest_prior_archive',
      date: priorSnapshot.date,
      // A partial recovery prior still owes the codes it withheld.
      currencyCodes: snapshotCurrencyCodes({ rates, coverage: priorSnapshot.coverage })
    })
  }

  if (sameDayCommittedSnapshot) {
    if (sameDayCommittedSnapshot.date !== publishDate) {
      throw new Error(
        `Committed same-day FX snapshot ${sameDayCommittedSnapshot.date} does not match ${publishDate}`
      )
    }
    const rates = normalizeTrustedSnapshotRates(sameDayCommittedSnapshot.rates, {
      label: `Committed same-day FX snapshot ${publishDate}`,
      minimumCurrencies
    })
    sources.push({
      kind: 'same_day_committed_archive',
      date: publishDate,
      currencyCodes: Object.keys(rates).sort()
    })
  }

  const currencyCodes = [...new Set(sources.flatMap((source) => source.currencyCodes))]
    .sort((left, right) => left.localeCompare(right))
  return { sources, currencyCodes }
}

function loadAllSnapshotsFromArchive({ latestDate = null, archiveDir = snapshotArchiveDir } = {}) {
  return listSnapshotArchiveDates({ archiveDir })
    .filter((date) => latestDate === null || date <= latestDate)
    .map((date) => loadSnapshotRecordFromArchive(date, { archiveDir }))
    .filter(Boolean)
    .sort((lhs, rhs) => lhs.date.localeCompare(rhs.date))
}

function pruneSnapshotArchive({
  retentionDays,
  latestDate = null,
  listDates = listSnapshotArchiveDates,
  removeFile = fs.removeSync
}) {
  const dates = listDates()
  if (dates.length === 0) {
    return []
  }

  const effectiveLatestDate = latestDate ?? dates[dates.length - 1]
  const earliestRetainedDate = dateDaysBeforeUTC(effectiveLatestDate, retentionDays - 1)
  const prunedDates = dates.filter((date) => date < earliestRetainedDate)

  for (const date of prunedDates) {
    removeFile(path.join(snapshotArchiveDir, `${date}.json`))
  }

  return prunedDates
}

async function fetchLatestRates(options = {}) {
  const { rates } = await fetchReconciledRates({
    ...options,
    // Compatibility wrapper for callers that only need the authoritative table.
    fetchSecondary: async () => null
  })
  return rates
}

function loadArchiveRateFallback({
  publishDate,
  env = process.env,
  loadArchiveSnapshot = loadCompleteSnapshotFromArchive,
  warn = console.warn,
  reason = null
} = {}) {
  if (!allowArchiveRateFallback({ env })) {
    return null
  }

  const fallbackRates = loadArchiveSnapshot(publishDate)
  if (!fallbackRates || Object.keys(fallbackRates).length === 0) {
    return null
  }

  const reasonText = reason?.message ? `: ${reason.message}` : ''
  warn(`Using exact-date archive fallback rates for ${publishDate}${reasonText}`)
  return toLowerSorted(fallbackRates)
}

function allowArchiveRateFallback({ env = process.env } = {}) {
  return /^(1|true|yes|on)$/i.test(String(env.CURRENCY_API_ALLOW_ARCHIVE_FALLBACK || ''))
}

/**
 * Fetch the full EUR-base rate table and independently cross-check its major
 * currencies. open.er-api.com remains authoritative for every published value;
 * Frankfurter/ECB is a tripwire, never a partial-table replacement.
 *
 * Returns { rates, reconciliation }. `reconciliation` carries the source
 * provenance + intersection agreement that gets emitted into snapshots/meta and
 * enforced by scripts/validate-package.js.
 */
async function fetchReconciledRates({
  publishDate = resolvePublishDate(),
  env = process.env,
  fetchJson = fetchJSON,
  fetchPrimary = fetchErApiSnapshot,
  fetchSecondary = fetchFrankfurterSnapshot,
  minimumIntersection = SECONDARY_MIN_CURRENCIES,
  loadArchiveSnapshot = loadCompleteSnapshotFromArchive,
  loadPriorTrustedSnapshot = loadPriorTrustedSnapshotFromArchive,
  loadSameDayCommittedSnapshot = loadSameDayCommittedSnapshotFromArchive,
  capture = captureIssue,
  warn = console.warn
} = {}) {
  // Capture both trusted archive boundaries before fetching or writing. The
  // committed same-day snapshot is read from HEAD, not from the fallback
  // candidate, so a later run cannot self-authorize a currency removal.
  const priorTrustedSnapshot = await loadPriorTrustedSnapshot({ publishDate })
  const sameDayCommittedSnapshot = await loadSameDayCommittedSnapshot({ publishDate })
  const trustedCurrencyBaseline = buildTrustedCurrencyBaseline({
    publishDate,
    priorSnapshot: priorTrustedSnapshot,
    sameDayCommittedSnapshot
  })

  // Primary: open.er-api.com, with the existing exact-date archive fallback.
  let primary = null
  let primaryError = null
  try {
    primary = await fetchPrimary({ fetchJson })
  } catch (error) {
    primaryError = error
    await capture({
      signal: 'upstream_fetch_failure',
      error,
      context: { workflow: 'daily_publish', source_url: ER_API_URL }
    })
    const fallbackRates = loadArchiveRateFallback({ publishDate, env, loadArchiveSnapshot, warn, reason: error })
    if (fallbackRates) {
      primary = { source: 'er-api-archive', date: publishDate, rates: fallbackRates }
    }
  }

  let quarantinedAnomalies = []
  if (primary && priorTrustedSnapshot) {
    const anomalyResult = quarantineGrossRateAnomalies({
      candidateRates: primary.rates,
      priorTrustedSnapshot
    })
    primary = { ...primary, rates: anomalyResult.rates }
    quarantinedAnomalies = anomalyResult.quarantinedAnomalies
    if (quarantinedAnomalies.length > 0) {
      const message = `fx_rate_anomaly_quarantined: ${quarantinedAnomalies.map((entry) => `${entry.code} ${entry.rejectedUpstreamRate}->${entry.priorRate} (${entry.ratio.toFixed(4)}x)`).join(', ')}`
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

  // Secondary: Frankfurter/ECB, best-effort. Its absence removes the independent
  // tripwire but never changes the authoritative full-table values.
  let secondary = null
  try {
    secondary = await fetchSecondary({ fetchJson })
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

  const baselineRates = Object.fromEntries(
    trustedCurrencyBaseline.currencyCodes.map((code) => [code, 1])
  )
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

  if (
    reconciliation.agreement &&
    reconciliation.agreement.intersectionCount < minimumIntersection
  ) {
    const error = new Error(
      `Frankfurter cross-check intersection is incomplete (${reconciliation.agreement.intersectionCount}/${minimumIntersection})`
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
  console.log(
    `Sources: published=${reconciliation.publishedSource} stale=${reconciliation.stale} ${summary}`
  )

  return { rates, reconciliation }
}

async function fetchJSON(url, timeoutMs) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  if (!response.ok) {
    throw new Error(`${url} returned HTTP ${response.status}`)
  }
  return response.json()
}

function buildCurrencyList(rates) {
  const list = {}
  for (const key of Object.keys(rates).sort()) {
    list[key] = ''
  }
  return list
}

function toDateStringUTC(date) {
  return date.toISOString().substring(0, 10)
}

function resolvePublishDate({ env = process.env, now = new Date() } = {}) {
  const explicitDate = env.PUBLISH_DATE || env.date_today || null
  if (!explicitDate) {
    return toDateStringUTC(now)
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(explicitDate)) {
    throw new Error(`Invalid PUBLISH_DATE: ${explicitDate}`)
  }

  const parsedDate = new Date(`${explicitDate}T00:00:00Z`)
  if (Number.isNaN(parsedDate.getTime()) || toDateStringUTC(parsedDate) !== explicitDate) {
    throw new Error(`Invalid PUBLISH_DATE: ${explicitDate}`)
  }

  return explicitDate
}

function resolveArchiveDateForPublish({ publishDate, reconciliation }) {
  const sourceDate = reconciliation?.publishedDate
  if (sourceDate !== publishDate) {
    throw new Error(
      `Primary FX source date ${sourceDate || 'missing'} does not match publish date ${publishDate}; refusing to relabel rates`
    )
  }
  return sourceDate
}

function dateDaysBeforeUTC(anchorDate, daysBefore) {
  const date = new Date(`${anchorDate}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() - daysBefore)
  return toDateStringUTC(date)
}

function computeCrossRates(fromRate, rates, fromCode = null) {
  return computeExactCrossRates(fromRate, rates, fromCode)
}

function buildArchiveYearPayloads(snapshots) {
  const byYear = {}

  for (const snapshot of snapshots) {
    const year = snapshot.date.slice(0, 4)
    byYear[year] ??= {
      year,
      base: 'eur',
      snapshots: []
    }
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

function buildArchiveManifest({ availableDates, latestRates, generatedAt, snapshots = null }) {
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
    // gapCount only counts missing dates; a listed date can still lack
    // currencies. Omitted when the caller cannot see the snapshots.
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

module.exports = {
  allowArchiveRateFallback,
  bestEffortRemoveDir,
  buildArchiveManifest,
  buildArchiveYearPayloads,
  buildSnapshotWindow,
  computeCrossRates,
  dateDaysBeforeUTC,
  fetchLatestRates,
  fetchReconciledRates,
  buildTrustedCurrencyBaseline,
  loadAllSnapshotsFromArchive,
  loadArchiveRateFallback,
  loadCompleteSnapshotFromArchive,
  loadPriorTrustedSnapshotFromArchive,
  loadSameDayCommittedSnapshotFromArchive,
  listSnapshotArchiveDates,
  loadSnapshotFromArchive,
  loadSnapshotRecordFromArchive,
  pruneSnapshotArchive,
  promoteBuildOutput,
  resolveArchiveDateForPublish,
  resolvePublishDate,
  saveSnapshotToArchive,
  snapshotRetentionDays,
  snapshotArchiveDir,
  toLowerSorted,
  writeArtifacts,
  writeJsonFile,
  writeTextFile
}

// Daily FX publish, run from a Cloudflare cron. Replaced the
// removed GitHub Actions publish job.
//
// Order is fail-closed: idempotency gate, archive load, upstream fetch and
// reconcile, build, validate. Only then does it touch the Pages API, and it
// deploys production last so a current production deployment proves the
// whole run finished.
import {
  HISTORY_DAYS,
  SNAPSHOT_RETENTION_DAYS,
  archiveFromPublishedYears,
  buildSnapshotWindow,
  classifyMissingHistoryDates,
  createHistoricalSnapshotFetcher,
  dateDaysBeforeUTC,
  generatePackageFiles,
  parseHistoricalSnapshot,
  toDateStringUTC
} from './build.mjs'
import { encodeAsset, MAX_BATCH_BYTES, MAX_BATCH_FILES } from './pages-upload.mjs'
import {
  UpstreamNotReadyError,
  createFetchJson,
  fetchReconciledRates,
  resolveArchiveDateForPublish
} from './reconcile.mjs'
import { VALIDATION_SAMPLE_FROM, validatePackage } from './validate.mjs'

const SAMPLE_CODES = new Set(VALIDATION_SAMPLE_FROM)
export const READBACK_ATTEMPTS = 24
export const READBACK_DELAY_MS = 5_000
const PER_CODE_FILE = /^(?:latest|history\/30d)\/([a-z0-9]+)\.(?:min\.)?json$/

// Validation reads every non-per-currency file plus the sample currency's
// latest and history files. Everything else is rendered again for upload.
function retainForValidation(relativePath) {
  const match = relativePath.match(PER_CODE_FILE)
  return match ? SAMPLE_CODES.has(match[1]) : true
}

/**
 * @param {{
 *   now?: Date
 *   fetchImpl?: typeof fetch
 *   createPages: () => ReturnType<typeof import('./pages-upload.mjs').createPagesClient>
 *   assetBaseUrl: string
 *   productionBranch?: string
 *   countryJsonText: string
 *   skeletonPackage: Record<string, unknown>
 *   capture: (issue: { signal: string, error?: Error, context?: Record<string, unknown> }) => Promise<unknown>
 *   dryRun?: boolean
 *   sleep?: (ms: number) => Promise<void>
 *   log?: (message: string) => void
 *   warn?: (message: string) => void
 * }} options
 */
export async function runDailyPublish({
  now = new Date(),
  fetchImpl = fetch,
  createPages,
  assetBaseUrl,
  productionBranch = 'main',
  countryJsonText,
  skeletonPackage,
  capture,
  dryRun = false,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = () => {},
  warn = () => {},
  telemetry = {},
  readbackAttempts = READBACK_ATTEMPTS,
  readbackDelayMs = READBACK_DELAY_MS
}) {
  const reported = new WeakSet()
  const report = async (issue) => {
    if (issue.error) reported.add(issue.error)
    await capture(issue)
  }

  try {
    return await publish({
      now,
      fetchImpl,
      createPages,
      assetBaseUrl,
      productionBranch,
      countryJsonText,
      skeletonPackage,
      report,
      dryRun,
      sleep,
      log,
      warn,
      telemetry,
      readbackAttempts,
      readbackDelayMs
    })
  } catch (error) {
    const normalized = error instanceof Error ? error : new Error(String(error))
    if (!reported.has(normalized)) {
      await report({
        signal: 'currency_publish_failed',
        error: normalized,
        context: { workflow: 'daily_publish', script: 'currency_publish' }
      })
    }
    throw normalized
  }
}

async function publish({
  now,
  fetchImpl,
  createPages,
  assetBaseUrl,
  productionBranch,
  countryJsonText,
  skeletonPackage,
  report,
  dryRun,
  sleep,
  log,
  warn,
  telemetry,
  readbackAttempts,
  readbackDelayMs
}) {
  assertStaticInputs({ countryJsonText, skeletonPackage })
  const { productionOrigin, pagesHost } = publishedHosts(assetBaseUrl)
  const publishDate = toDateStringUTC(now)
  const fetchJson = createFetchJson(fetchImpl)

  let initialProbe = null
  if (!dryRun) {
    initialProbe = await probePublishedHosts({ fetchJson, productionOrigin, pagesHost, publishDate })
    const published = publishedDatesFromProbe(initialProbe)
    telemetry.served = published
    telemetry.hostStates = hostStateSummary(initialProbe)
    log(`Published latestDate: production=${published.production} latest=${published.latest} dated=${published.dated}`)
    if (Object.values(initialProbe).some((host) => host.state === 'ahead')) {
      throw new Error(`Published latestDate is ahead of ${publishDate}: ${JSON.stringify(published)}`)
    }
    if (
      typeof published.production === 'string' &&
      typeof published.latest === 'string' &&
      published.latest > published.production &&
      published.latest < publishDate
    ) {
      throw new Error(
        `latest alias (${published.latest}) is ahead of production (${published.production}) for an earlier day; refusing to race an unfinished promotion for ${publishDate}`
      )
    }
    if (Object.values(initialProbe).every((host) => host.state === 'serving_today')) {
      return { status: 'already_published', publishDate }
    }
  }

  const { archive, manifest: baselineManifest } = await loadPublishedArchiveWithManifest({ fetchJson, productionOrigin })
  const priorDates = archive.listDates().filter((date) => date < publishDate)
  const priorDate = priorDates.length > 0 ? priorDates[priorDates.length - 1] : null
  const priorQuarantinedStreaks = priorDate
    ? await loadPriorQuarantinedStreaks({ fetchJson, productionOrigin, expectedDate: priorDate })
    : {}
  let built
  try {
    built = await buildDay({
      publishDate,
      now,
      archive,
      fetchJson,
      pagesHost,
      countryJsonText,
      skeletonPackage,
      workflow: 'daily_publish',
      report,
      log,
      warn,
      priorQuarantinedStreaks,
      onMetadata: (metadata) => Object.assign(telemetry, metadata)
    })
  } catch (error) {
    if (error instanceof UpstreamNotReadyError) {
      return {
        status: 'waiting_for_upstream',
        publishDate,
        upstreamDate: error.upstreamDate
      }
    }
    throw error
  }
  telemetry.fileCount = built.fileCount

  if (dryRun) {
    return { status: 'dry_run', publishDate: built.publicationDate, fileCount: built.fileCount, totalBytes: built.totalBytes }
  }

  // Repair only missing/unconfirmed branches in canonical promotion order:
  // dated snapshot first, then latest alias, then production last.
  const branches = [
    ...(initialProbe?.dated.state === 'serving_today' ? [] : [built.publicationDate]),
    ...(initialProbe?.latest.state === 'serving_today' ? [] : ['latest']),
    ...(initialProbe?.production.state === 'serving_today' ? [] : [productionBranch])
  ]

  const pages = createPages()
  const baselineAvailableDatesJson = JSON.stringify([...baselineManifest.availableDates].sort())
  const baselineProductionDate = initialProbe?.production.metaDate ?? null
  const baselineLatestDate = initialProbe?.latest.metaDate ?? null
  let deployedLatest = false
  const ownIds = new Set()

  const trackedPages = {
    ...pages,
    async createDeployment(input) {
      const deployment = await pages.createDeployment(input)
      ownIds.add(deployment.id)
      if (input.branch === 'latest') deployedLatest = true
      return deployment
    }
  }
  // Snapshot the newest deployment ID after buildDay() and before asset
  // check-missing/upload starts. beforeDeploy() compares against this baseline
  // to reject foreign deployments that land during upload or between branch
  // deploys, alongside the in-progress check and the manifest/meta checks
  // against the pre-build baseline. Because there is no shared cross-isolate
  // lock or Pages CAS, this narrows races on a best-effort basis rather than
  // guaranteeing mutual exclusion (e.g. a foreign deploy that completed during
  // buildDay() and has not yet propagated, or one submitted after beforeDeploy
  // returns, is not caught here).
  const baselineDeployments = await trackedPages.listDeployments()
  const baselineForeignDeploymentId = baselineDeployments.find((deployment) => !ownIds.has(deployment?.id))?.id ?? ''

  const { uploadedCount, deployments, served, hostStates, readbackConfirmed } = await deployDay({
    built,
    pages: trackedPages,
    branches,
    commitMessage: `FX rates ${built.publicationDate} (cloudflare cron)`,
    readbackHosts: ['production', 'latest', 'dated'],
    fetchJson,
    productionOrigin,
    pagesHost,
    workflow: 'daily_publish',
    report,
    sleep,
    readbackAttempts,
    readbackDelayMs,
    allowUnconfirmedReadback: true,
    onUploaded: (count) => { telemetry.uploadedCount = count },
    beforeDeploy: async (branch) => {
      // Guard against overwriting or racing a concurrent backfill/promotion that
      // moved production or `latest` after this run read the published archive.
      // Note: Cloudflare Pages Direct Upload has no server-side CAS header, so
      // this narrows the race without claiming server-side atomicity.
      const currentManifest = await fetchJson(`${productionOrigin}/archive-manifest.min.json`, 10_000)
      const currentDatesJson = JSON.stringify([...(currentManifest?.availableDates || [])].sort())
      if (currentManifest?.latestDate !== baselineManifest.latestDate || currentDatesJson !== baselineAvailableDatesJson) {
        throw new Error(
          `Production archive changed during publish before deploying ${branch} (was ${baselineManifest.latestDate} with ${baselineManifest.availableDates.length} dates, now ${currentManifest?.latestDate ?? 'missing'} with ${currentManifest?.availableDates?.length ?? 0} dates); refusing to overwrite concurrent promotion`
        )
      }
      const [currentMeta, currentLatestMeta] = await Promise.all([
        readHostMeta(fetchJson, productionOrigin),
        readHostMeta(fetchJson, `https://latest.${pagesHost}`)
      ])
      if (currentMeta.metaDate !== baselineProductionDate) {
        throw new Error(
          `Production latestDate changed during publish before deploying ${branch} (was ${baselineProductionDate}, now ${currentMeta.metaDate}); refusing to overwrite concurrent promotion`
        )
      }
      const allowedLatestDates = deployedLatest
        ? new Set([baselineLatestDate, built.publicationDate])
        : new Set([baselineLatestDate])
      if (!allowedLatestDates.has(currentLatestMeta.metaDate)) {
        throw new Error(
          `latest alias changed during publish before deploying ${branch} (was ${baselineLatestDate}, now ${currentLatestMeta.metaDate}); refusing to race concurrent promotion`
        )
      }
      const list = await trackedPages.listDeployments()
      const busy = list.find((deployment) => {
        if (ownIds.has(deployment?.id)) return false
        const stageStatus = deployment?.latest_stage?.status
        return stageStatus !== 'success' && stageStatus !== 'failure' && stageStatus !== 'canceled' && stageStatus !== 'skipped'
      })
      if (busy) {
        throw new Error(
          `Another Pages deployment (${busy.environment ?? 'unknown'}) is in progress before deploying ${branch}; refusing concurrent promotion`
        )
      }
      const newestForeign = list.find((deployment) => !ownIds.has(deployment?.id))
      const newestForeignId = newestForeign?.id ?? null
      if ((newestForeignId ?? '') !== baselineForeignDeploymentId) {
        throw new Error(
          `Another Pages deployment landed during publish before deploying ${branch}; refusing to overwrite concurrent promotion`
        )
      }
    }
  })
  telemetry.uploadedCount = uploadedCount
  if (served) telemetry.served = served
  if (hostStates) telemetry.hostStates = hostStates

  if (!readbackConfirmed) {
    return {
      status: 'published_unconfirmed',
      publishDate: built.publicationDate,
      fileCount: built.fileCount,
      uploadedCount,
      deployments
    }
  }

  log(`Published ${built.publicationDate}: ${built.fileCount} files, ${uploadedCount} uploaded, deployments ${deployments.map((d) => d.branch).join(', ')}`)
  return { status: 'published', publishDate: built.publicationDate, fileCount: built.fileCount, uploadedCount, deployments }
}

export function publishedHosts(assetBaseUrl) {
  const base = new URL(assetBaseUrl)
  return { productionOrigin: base.origin, pagesHost: base.host }
}

/**
 * Build and validate one day's package against `archive`, exactly as the
 * daily run does. Mutates `archive` the same way (saves the day, prunes,
 * fills gaps from dated branches). Writes nothing to Pages.
 */
export async function buildDay({
  publishDate,
  now,
  archive,
  fetchJson,
  pagesHost,
  countryJsonText,
  skeletonPackage,
  workflow,
  report,
  log,
  warn,
  priorQuarantinedStreaks = null,
  onMetadata = () => {}
}) {
  const carriedRecords = new Map(
    archive.listDates().map((date) => [date, archive.loadRecord(date)])
  )

  const { rates: latestRates, reconciliation, sameDayCommittedSnapshot } = await fetchReconciledRates({
    publishDate,
    now,
    archive,
    fetchJson,
    capture: report,
    warn,
    log,
    priorQuarantinedStreaks,
    onMetadata
  })
  const publicationDate = resolveArchiveDateForPublish({ publishDate, reconciliation })
  log(`Fetched ${Object.keys(latestRates).length} currencies for ${publicationDate} (source=${reconciliation.publishedSource})`)

  archive.save(publicationDate, latestRates)
  archive.prune({ retentionDays: SNAPSHOT_RETENTION_DAYS, latestDate: publicationDate })
  const recentSnapshots = await buildSnapshotWindow({
    todayDate: publicationDate,
    latestRates,
    retentionDays: SNAPSHOT_RETENTION_DAYS,
    archive,
    fetchSnapshot: createHistoricalSnapshotFetcher({ fetchJson, pagesHost, warn }),
    log
  })
  const archiveSnapshots = archive.loadAll({ latestDate: publicationDate })
  const historyStartDate = dateDaysBeforeUTC(publicationDate, HISTORY_DAYS - 1)
  const historySnapshots = recentSnapshots.filter(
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
      historyDays: HISTORY_DAYS
    })
    const message =
      `History/30d calendar window incomplete: got ${historySnapshots.length}/${HISTORY_DAYS} snapshots for ${historyStartDate}..${publicationDate}` +
      (missingDates.length > 0 ? ` (missing: ${missingDates.join(', ')})` : '')
    // Only page Sentry when a new gap opens (or on cold start / dropped carried date).
    // Already-known historical gaps stay logged via warn() until they roll out of the window.
    if (newMissingDates.length > 0) {
      const error = new Error(message)
      await report({
        signal: 'history_window_shorter_than_30_days',
        error,
        context: {
          workflow,
          latest_date: publicationDate,
          history_start_date: historyStartDate,
          available_history_days: historySnapshots.length,
          required_history_days: HISTORY_DAYS,
          missing_dates: missingDates,
          new_missing_dates: newMissingDates,
          carried_missing_dates: carriedMissingDates
        }
      })
    }
    warn(message)
  }

  assertArchiveCarried({ carriedRecords, archiveSnapshots, publicationDate })

  const packageInput = {
    dateToday: publicationDate,
    latestRates,
    archiveSnapshots,
    historySnapshots,
    reconciliation,
    generatedAt: now.toISOString(),
    countryJsonText,
    skeletonPackage
  }

  // Pass 1: hash every file and keep only what validation reads.
  const manifest = {}
  const retained = new Map()
  let totalBytes = 0
  for (const [relativePath, text] of generatePackageFiles(packageInput)) {
    const key = `/${relativePath}`
    if (Object.hasOwn(manifest, key)) throw new Error(`Package renders ${relativePath} twice`)
    manifest[key] = encodeAsset(relativePath, text).hash
    totalBytes += text.length
    if (retainForValidation(relativePath)) retained.set(relativePath, text)
  }
  const fileCount = Object.keys(manifest).length
  log(`Built ${fileCount} files (${totalBytes} chars) for ${publicationDate}`)

  try {
    const { summary } = validatePackage({
      readText: (relativePath) => {
        if (retained.has(relativePath)) return retained.get(relativePath)
        if (Object.hasOwn(manifest, `/${relativePath}`)) {
          throw new Error(`publisher bug: validation read unretained file ${relativePath}`)
        }
        return undefined
      },
      sameDayCommittedSnapshot,
      warn
    })
    log(summary)
  } catch (error) {
    await report({
      signal: 'validate_package_failed',
      error,
      context: { workflow, script: 'validate_package' }
    })
    throw error
  }
  retained.clear()

  return { publicationDate, packageInput, manifest, fileCount, totalBytes }
}

/**
 * Upload what Pages lacks, deploy `branches` in order, then read back
 * `readbackHosts` until each serves the day. `beforeDeploy(branch)` runs
 * right before each deployment and can refuse it by throwing.
 */
export async function deployDay({
  built,
  pages,
  branches,
  commitMessage,
  readbackHosts,
  fetchJson,
  productionOrigin,
  pagesHost,
  workflow,
  report,
  sleep,
  beforeDeploy = async () => {},
  readbackAttempts = READBACK_ATTEMPTS,
  readbackDelayMs = READBACK_DELAY_MS,
  allowUnconfirmedReadback = false,
  onUploaded = () => {}
}) {
  const { publicationDate, packageInput, manifest } = built
  const deployments = []
  let uploadedCount = 0
  let branch = null
  let served = null
  let readbackConfirmed = false
  try {
    const hashes = [...new Set(Object.values(manifest))]
    const missing = new Set(await pages.checkMissing(hashes))

    // Pass 2: render again, upload only what Pages lacks, in bounded batches.
    let batch = []
    let batchBytes = 0
    const flush = async () => {
      if (batch.length === 0) return
      await pages.upload(batch)
      uploadedCount += batch.length
      batch = []
      batchBytes = 0
    }
    if (missing.size > 0) {
      for (const [relativePath, text] of generatePackageFiles(packageInput)) {
        const encoded = encodeAsset(relativePath, text)
        if (encoded.hash !== manifest[`/${relativePath}`]) {
          throw new Error(`Package render is not deterministic for ${relativePath}`)
        }
        if (!missing.has(encoded.hash)) continue
        missing.delete(encoded.hash)
        batch.push(encoded)
        batchBytes += encoded.base64.length
        if (batchBytes >= MAX_BATCH_BYTES || batch.length >= MAX_BATCH_FILES) await flush()
      }
      await flush()
      if (missing.size > 0) throw new Error(`Pages still lacks ${missing.size} asset(s) after upload`)
    }
    onUploaded(uploadedCount)
    await pages.upsertHashes(hashes)

    // The daily run deploys the dated branch, then the latest alias, then
    // production as the commit marker.
    for (branch of branches) {
      await beforeDeploy(branch)
      deployments.push(await pages.createDeployment({ manifest, branch, commitMessage }))
    }
    branch = null
    // An accepted deployment is not proof that clients see it. Read back
    // every deployed host (meta + dated base rates + USD quote) before
    // reporting success.
    let probe = null
    for (let attempt = 1; attempt <= readbackAttempts; attempt += 1) {
      probe = await probePublishedHosts({ fetchJson, productionOrigin, pagesHost, publishDate: publicationDate })
      served = publishedDatesFromProbe(probe)
      if (readbackHosts.every((host) => probe[host].state === 'serving_today')) {
        readbackConfirmed = true
        break
      }
      if (attempt < readbackAttempts) await sleep(readbackDelayMs)
    }
    if (!readbackConfirmed && !allowUnconfirmedReadback) {
      throw new Error(`Pages accepted the deployments but hosts are not serving ${publicationDate}: ${JSON.stringify(served)}`)
    }
    return { uploadedCount, deployments, served, hostStates: probe ? hostStateSummary(probe) : null, readbackConfirmed }
  } catch (error) {
    await report({
      signal: 'cloudflare_deploy_failure',
      error,
      context: {
        workflow,
        step: 'deploy_cloudflare',
        branch,
        completed_branches: deployments.map((deployment) => deployment.branch)
      }
    })
    throw error
  }
}

export function assertStaticInputs({ countryJsonText, skeletonPackage }) {
  if (typeof countryJsonText !== 'string' || countryJsonText.length === 0) {
    throw new Error('country.json must be bundled as raw text')
  }
  JSON.parse(countryJsonText)
  if (!skeletonPackage || typeof skeletonPackage !== 'object' || typeof skeletonPackage.name !== 'string') {
    throw new Error('skeleton-package.json is missing from the bundle')
  }
}

async function readHostMeta(fetchJson, origin) {
  try {
    const meta = await fetchJson(`${origin}/meta.min.json`, 10_000)
    const metaDate = typeof meta?.latestDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(meta.latestDate)
      ? meta.latestDate
      : null
    return { ok: true, status: 200, metaDate }
  } catch (error) {
    const status = Number.isInteger(error?.status) ? error.status : null
    return { ok: false, status, metaDate: null }
  }
}

async function verifyHostDatedContent(fetchJson, origin, publishDate) {
  try {
    const [baseRates, usdQuote] = await Promise.all([
      fetchJson(`${origin}/snapshots/base-rates.min.json`, 10_000),
      fetchJson(`${origin}/latest/usd.json`, 10_000)
    ])
    const baseOk = parseHistoricalSnapshot(publishDate, baseRates, { strictEurSelfRate: true }) !== null
    const quoteOk =
      Boolean(usdQuote) &&
      typeof usdQuote === 'object' &&
      !Array.isArray(usdQuote) &&
      usdQuote.date === publishDate &&
      String(usdQuote.from || '').toLowerCase() === 'usd' &&
      Number.isFinite(usdQuote.rates?.eur) &&
      usdQuote.rates.eur > 0
    return baseOk && quoteOk
  } catch {
    return false
  }
}

/**
 * Probe production, `latest`, and the dated branch for `publishDate`.
 * Never trusts `meta.min.json` alone for `serving_today`: when a host claims
 * `publishDate` (or when `verifyQuote` is true for final alarm reconciliation),
 * it also reads `snapshots/base-rates.min.json` and `latest/usd.json` and checks
 * exact date, EUR base, coverage, and a readable positive USD/EUR quote.
 *
 * Each host is classified into:
 * `serving_today` | `stale` | `ahead` | `missing` | `unreadable`
 */
export async function probePublishedHosts({
  fetchJson,
  productionOrigin,
  pagesHost,
  publishDate,
  verifyQuote = false
}) {
  const probeOne = async (origin, forceContentCheck) => {
    const meta = await readHostMeta(fetchJson, origin)
    if (!meta.ok) {
      if (forceContentCheck) {
        const quoteReadable = await verifyHostDatedContent(fetchJson, origin, publishDate)
        if (quoteReadable) {
          return { state: 'serving_today', metaDate: publishDate, quoteReadable: true }
        }
      }
      return {
        state: meta.status === 404 ? 'missing' : 'unreadable',
        metaDate: null,
        quoteReadable: false
      }
    }
    if (!meta.metaDate) {
      return { state: 'unreadable', metaDate: null, quoteReadable: false }
    }
    if (meta.metaDate > publishDate) {
      return { state: 'ahead', metaDate: meta.metaDate, quoteReadable: false }
    }
    if (meta.metaDate === publishDate || forceContentCheck) {
      const quoteReadable = await verifyHostDatedContent(fetchJson, origin, publishDate)
      if (quoteReadable) {
        return { state: 'serving_today', metaDate: meta.metaDate, quoteReadable: true }
      }
      return {
        state: meta.metaDate < publishDate ? 'stale' : 'unreadable',
        metaDate: meta.metaDate,
        quoteReadable: false
      }
    }
    return { state: 'stale', metaDate: meta.metaDate, quoteReadable: false }
  }

  const [production, latest, dated] = await Promise.all([
    probeOne(productionOrigin, verifyQuote),
    probeOne(`https://latest.${pagesHost}`, false),
    probeOne(`https://${publishDate}.${pagesHost}`, false)
  ])
  return { production, latest, dated }
}

export function publishedDatesFromProbe(probe) {
  return {
    production: probe?.production?.metaDate ?? null,
    latest: probe?.latest?.metaDate ?? null,
    dated: probe?.dated?.metaDate ?? null
  }
}

export function hostStateSummary(probe) {
  return {
    production: probe?.production?.state ?? 'unreadable',
    latest: probe?.latest?.state ?? 'unreadable',
    dated: probe?.dated?.state ?? 'unreadable'
  }
}

export async function readPublishedDates({ fetchJson, productionOrigin, pagesHost, publishDate }) {
  const read = async (url) => {
    try {
      const meta = await fetchJson(url, 10_000)
      return typeof meta?.latestDate === 'string' ? meta.latestDate : null
    } catch {
      return null
    }
  }
  const [production, latest, dated] = await Promise.all([
    read(`${productionOrigin}/meta.min.json`),
    read(`https://latest.${pagesHost}/meta.min.json`),
    read(`https://${publishDate}.${pagesHost}/meta.min.json`)
  ])
  return { production, latest, dated }
}

async function loadPriorQuarantinedStreaks({ fetchJson, productionOrigin, expectedDate }) {
  try {
    const baseRates = await fetchJson(`${productionOrigin}/snapshots/base-rates.json`, 10_000)
    if (!baseRates || typeof baseRates !== 'object' || baseRates.date !== expectedDate) {
      return {}
    }
    const streaks = {}
    if (baseRates.quarantinedStreaks && typeof baseRates.quarantinedStreaks === 'object') {
      for (const [code, count] of Object.entries(baseRates.quarantinedStreaks)) {
        if (Number.isInteger(count) && count > 0) {
          streaks[String(code).toLowerCase()] = count
        }
      }
    }
    if (Array.isArray(baseRates.quarantinedAnomalies)) {
      for (const entry of baseRates.quarantinedAnomalies) {
        const code = typeof entry?.code === 'string' ? entry.code.toLowerCase() : ''
        if (code && !streaks[code]) {
          streaks[code] = 1
        }
      }
    }
    return streaks
  } catch {
    return {}
  }
}

async function loadPublishedArchiveWithManifest({ fetchJson, productionOrigin }) {
  const manifest = await fetchJson(`${productionOrigin}/archive-manifest.min.json`, 30_000)
  const years = [...new Set((manifest?.availableDates || []).map((date) => String(date).slice(0, 4)))].sort()
  const yearPayloads = []
  for (const year of years) {
    yearPayloads.push(await fetchJson(`${productionOrigin}/archive-years/${year}.min.json`, 30_000))
  }
  return { archive: archiveFromPublishedYears({ manifest, yearPayloads }), manifest }
}

export async function loadPublishedArchive({ fetchJson, productionOrigin }) {
  const { archive } = await loadPublishedArchiveWithManifest({ fetchJson, productionOrigin })
  return archive
}

// The published archive is the only copy carried forward. Every prior date
// still inside retention must come out unchanged.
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

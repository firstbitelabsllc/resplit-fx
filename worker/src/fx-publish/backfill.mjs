// Rebuild FX days the daily publish missed from saved upstream
// responses. Same builder, validation and Pages upload as the daily run
// (publisher.mjs buildDay/deployDay); only the upstream bodies come from the
// saved record instead of the network, and the guard below decides what may
// be written.
import sources from '../../../scripts/lib/sources.js'
import { toDateStringUTC } from './build.mjs'
import {
  assertStaticInputs,
  buildDay,
  deployDay,
  loadPublishedArchive,
  publishedHosts,
  readPublishedDates
} from './publisher.mjs'
import { createFetchJson } from './reconcile.mjs'

const { ER_API_URL, FRANKFURTER_URL, parseErApiSnapshot, parseFrankfurterSnapshot } = sources
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

/**
 * The history guard for one saved day. Published days never change; a
 * missing day is inserted without moving any host backward.
 *
 * - `already_published`: production's archive holds the day, or the day is
 *   older than production and its dated branch already serves it. No write.
 * - `insert`: older than production and absent. Deploy the dated branch only;
 *   the next daily run carries it into production's archive through the
 *   dated-branch gap fill.
 * - `advance`: newer than production (the daily run never happened). Deploy
 *   the dated branch, `latest`, then production, as the daily run would. A
 *   dated branch already serving the day is an unfinished publish to finish.
 *   The published dates are read again right before `latest` and production
 *   (assertHostsStillBehind, plus the Pages deployment list), so a daily run
 *   in between is never rolled back, and `--publish` refuses to run near a
 *   cron slot (assertOutsidePublishWindows), where a cron deploy may be
 *   accepted but not yet served.
 */
export function decideBackfillDay({ date, today, published, archiveDates }) {
  if (!ISO_DATE.test(date)) throw new Error(`Backfill date ${date} is not YYYY-MM-DD`)
  if (date > today) throw new Error(`Backfill date ${date} is after today ${today}`)
  if (archiveDates.has(date)) return 'already_published'
  const { production, latest, dated } = published
  if (typeof production !== 'string') {
    throw new Error('Production meta.min.json has no latestDate; refusing backfill')
  }
  if (date <= production) {
    return date === production || dated === date ? 'already_published' : 'insert'
  }
  if (typeof latest === 'string' && latest > date) {
    throw new Error(`latest alias serves ${latest}, ahead of production ${production}; refusing to move it back to ${date}`)
  }
  return 'advance'
}

/**
 * Refuse a saved day whose er-api or Frankfurter body is missing or does not
 * parse as that upstream's response. The daily run publishes er-api alone
 * when Frankfurter is down, but a saved day always had both bodies, so a bad
 * saved Frankfurter body must not quietly skip the >5% cross-check. A valid
 * Frankfurter body dated before the day (weekends) is accepted.
 */
export function assertSavedDayReadable(day) {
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
  parse('er-api.json', day.erApiText, parseErApiSnapshot)
  parse('frankfurter.json', day.frankfurterText, parseFrankfurterSnapshot)
}

/**
 * Production and `latest` may have moved since the day was planned (a daily
 * run in between). Re-read right before deploying either, and refuse unless
 * production is still older than the day and `latest` is not past it.
 */
export async function assertHostsStillBehind({ date, read }) {
  const { production, latest } = await read()
  if (typeof production !== 'string' || production >= date || (typeof latest === 'string' && latest > date)) {
    throw new Error(
      `Published state moved while backfilling ${date} (production=${production} latest=${latest}); refusing to deploy latest or production`
    )
  }
}

// Minutes either side of a daily publish slot in which `--publish` refuses.
// Matches the 15-minute daily publish monitor maxRuntime so a slow cron build,
// upload/readback, or Pages propagation lag is covered before hosts update.
export const CRON_WINDOW_MINUTES = 15
const MINUTE_MS = 60_000
const DAY_MS = 24 * 60 * MINUTE_MS

/**
 * The daily publish slots, in minutes after 00:00 UTC, from the text of
 * wrangler.fx-publish.jsonc, the config the cron itself deploys from.
 * Understands daily `M <hours> * * *` schedules where `<hours>` is a single
 * hour (`1`), a comma-separated list (`1,3`), an inclusive range (`1-23`), or
 * a comma-separated mix (`1,3-5`). Anything else is refused so a new schedule
 * cannot silently fall outside the guard.
 */
export function readPublishCronSlots(wranglerJsoncText) {
  const config = JSON.parse(stripJsoncComments(wranglerJsoncText))
  const crons = config?.triggers?.crons
  if (!Array.isArray(crons) || crons.length === 0) {
    throw new Error('wrangler.fx-publish.jsonc has no triggers.crons; refusing to guess the publish slots')
  }
  const slots = []
  for (const cron of crons) {
    const raw = String(cron).trim()
    const fields = raw.split(/\s+/)
    if (fields.length !== 5 || fields[2] !== '*' || fields[3] !== '*' || fields[4] !== '*') {
      throw new Error(`Publish cron "${cron}" is not a daily "M H * * *" schedule; update the backfill window guard`)
    }
    const [minuteField, hourField] = fields
    if (!/^\d{1,2}$/.test(minuteField)) {
      throw new Error(`Publish cron "${cron}" is not a daily "M H * * *" schedule; update the backfill window guard`)
    }
    const minute = Number(minuteField)
    if (minute > 59) {
      throw new Error(`Publish cron "${cron}" is not a daily "M H * * *" schedule; update the backfill window guard`)
    }
    const hours = parseCronHours(hourField)
    if (!hours) {
      throw new Error(`Publish cron "${cron}" is not a daily "M H * * *" schedule; update the backfill window guard`)
    }
    for (const hour of hours) {
      slots.push(hour * 60 + minute)
    }
  }
  return [...new Set(slots)].sort((left, right) => left - right)
}

function parseCronHours(hourField) {
  if (typeof hourField !== 'string' || hourField.length === 0) return null
  const parts = hourField.split(',')
  const hours = []
  for (const part of parts) {
    const single = /^(\d{1,2})$/.exec(part)
    if (single) {
      const hour = Number(single[1])
      if (hour > 23) return null
      hours.push(hour)
      continue
    }
    const range = /^(\d{1,2})-(\d{1,2})$/.exec(part)
    if (range) {
      const start = Number(range[1])
      const end = Number(range[2])
      if (start > 23 || end > 23 || start > end) return null
      for (let hour = start; hour <= end; hour += 1) hours.push(hour)
      continue
    }
    return null
  }
  return hours.length > 0 ? hours : null
}

function stripJsoncComments(text) {
  let out = ''
  let inString = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (inString) {
      out += char
      if (char === '\\') out += text[++index] ?? ''
      else if (char === '"') inString = false
    } else if (char === '"') {
      inString = true
      out += char
    } else if (char === '/' && text[index + 1] === '/') {
      while (index < text.length && text[index] !== '\n') index += 1
      out += '\n'
    } else if (char === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2)
      index = end === -1 ? text.length : end + 1
    } else {
      out += char
    }
  }
  return out
}

/**
 * Refuse within CRON_WINDOW_MINUTES of any daily publish slot, naming the
 * next safe time. A deploy the cron has made but Pages is not yet serving is
 * invisible to assertHostsStillBehind, so a backfill there could move
 * production back a day.
 */
export function assertOutsidePublishWindows({ now, slots, marginMinutes = CRON_WINDOW_MINUTES }) {
  const margin = marginMinutes * MINUTE_MS
  const nowMs = now.getTime()
  const midnight = Math.floor(nowMs / DAY_MS) * DAY_MS
  const windows = []
  for (const dayOffset of [-1, 0, 1]) {
    for (const slot of slots) {
      const at = midnight + dayOffset * DAY_MS + slot * MINUTE_MS
      windows.push({ at, start: at - margin, end: at + margin })
    }
  }
  const inside = (ms) => windows.find((window) => ms > window.start && ms < window.end)
  const hit = inside(nowMs)
  if (!hit) return
  let safe = hit.end
  for (let next = inside(safe); next; next = inside(safe)) safe = next.end
  const hhmm = (ms) => new Date(ms).toISOString().slice(11, 16)
  throw new Error(
    `Refusing to publish at ${new Date(nowMs).toISOString()}: within ${marginMinutes} minutes of the ${hhmm(hit.at)} UTC daily publish. Next safe start: ${new Date(safe).toISOString()}.`
  )
}

/**
 * Refuse while any Pages deployment this run did not make is still in
 * progress (queued or deploying), so a cron deploy Pages has accepted but
 * not finished is never overtaken. A finished deploy the edge is still
 * propagating does not show here; the publish windows cover that.
 */
export async function assertNoForeignDeploymentInProgress({ pages, ownIds }) {
  const deployments = await pages.listDeployments()
  const busy = deployments.find((deployment) => {
    if (ownIds.has(deployment?.id)) return false
    const status = deployment?.latest_stage?.status
    return status !== 'success' && status !== 'failure' && status !== 'canceled' && status !== 'skipped'
  })
  if (busy) {
    throw new Error(
      `Pages deployment ${busy.id} (${busy.environment ?? 'unknown'}, stage ${busy.latest_stage?.name ?? '?'} ${busy.latest_stage?.status ?? '?'}) is still in progress; refusing to deploy latest or production`
    )
  }
}

/**
 * Serve the two upstream URLs from one saved day. Anything else goes to the
 * network (pages.dev reads). A missing saved body fails closed: falling
 * through to the live upstream would stamp today's rates into a past day.
 */
export function savedUpstreamFetchJson(day, fetchJson) {
  const saved = new Map([
    [ER_API_URL, day.erApiText],
    [FRANKFURTER_URL, day.frankfurterText]
  ])
  return async (url, timeoutMs) => {
    if (!saved.has(url)) return fetchJson(url, timeoutMs)
    const text = saved.get(url)
    if (typeof text !== 'string' || text.length === 0) {
      throw new Error(`No saved upstream response for ${url} on ${day.date}`)
    }
    return JSON.parse(text)
  }
}

/**
 * @param {{
 *   days: Array<{ date: string, generatedAt: Date, erApiText: string, frankfurterText: string }>
 *   publishSlots?: number[]  required to publish: readPublishCronSlots(wrangler.fx-publish.jsonc)
 *   clock?: () => Date
 *   today?: string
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
export async function runBackfill({
  days,
  publishSlots = null,
  clock = () => new Date(),
  today = toDateStringUTC(clock()),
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
  warn = () => {}
}) {
  assertStaticInputs({ countryJsonText, skeletonPackage })
  if (!dryRun) {
    if (!Array.isArray(publishSlots) || publishSlots.length === 0) {
      throw new Error('Publishing a backfill needs the daily publish slots (wrangler.fx-publish.jsonc triggers.crons)')
    }
    assertOutsidePublishWindows({ now: clock(), slots: publishSlots })
  }
  const ordered = [...days].sort((lhs, rhs) => lhs.date.localeCompare(rhs.date))
  for (let index = 1; index < ordered.length; index += 1) {
    if (ordered[index].date === ordered[index - 1].date) throw new Error(`Backfill lists ${ordered[index].date} twice`)
  }
  for (const day of ordered) {
    if (!(day.generatedAt instanceof Date) || Number.isNaN(day.generatedAt.getTime())) {
      throw new Error(`Backfill day ${day.date} has no valid generatedAt`)
    }
    assertSavedDayReadable(day)
  }

  const { productionOrigin, pagesHost } = publishedHosts(assetBaseUrl)
  const fetchJson = createFetchJson(fetchImpl)
  // One archive for the whole run: each built day is saved into it, so the
  // next day sees it exactly as it would after the real deploy, and a dry
  // run builds the same bytes as a publish.
  const archive = await loadPublishedArchive({ fetchJson, productionOrigin })
  const archiveDates = new Set(archive.listDates())
  let pages = null
  const ownIds = new Set()
  const results = []

  for (const day of ordered) {
    const published = await readPublishedDates({ fetchJson, productionOrigin, pagesHost, publishDate: day.date })
    const action = decideBackfillDay({ date: day.date, today, published, archiveDates })
    log(`Backfill ${day.date}: ${action} (production=${published.production} latest=${published.latest} dated=${published.dated})`)
    if (action === 'already_published') {
      results.push({ date: day.date, action, status: 'already_published' })
      continue
    }

    const built = await buildDay({
      publishDate: day.date,
      now: day.generatedAt,
      archive,
      fetchJson: savedUpstreamFetchJson(day, fetchJson),
      pagesHost,
      countryJsonText,
      skeletonPackage,
      workflow: 'fx_backfill',
      report: capture,
      log,
      warn
    })
    if (dryRun) {
      results.push({ date: day.date, action, status: 'dry_run', fileCount: built.fileCount })
      continue
    }

    if (!pages) {
      const client = createPages()
      pages = {
        ...client,
        async createDeployment(input) {
          const deployment = await client.createDeployment(input)
          ownIds.add(deployment.id)
          return deployment
        }
      }
    }
    const advance = action === 'advance'
    const { uploadedCount, deployments } = await deployDay({
      built,
      pages,
      branches: advance ? [day.date, 'latest', productionBranch] : [day.date],
      commitMessage: `FX rates ${day.date} (backfill from saved upstream)`,
      readbackHosts: advance ? ['production', 'latest', 'dated'] : ['dated'],
      fetchJson,
      productionOrigin,
      pagesHost,
      workflow: 'fx_backfill',
      report: capture,
      sleep,
      beforeDeploy: async (branch) => {
        // Building and uploading take minutes, so a run can drift into a cron
        // slot. Check before every deployment, the dated branch included: a
        // dated branch left ahead of production blocks that slot's daily run.
        assertOutsidePublishWindows({ now: clock(), slots: publishSlots })
        if (branch === day.date) return
        await assertHostsStillBehind({
          date: day.date,
          read: () => readPublishedDates({ fetchJson, productionOrigin, pagesHost, publishDate: day.date })
        })
        await assertNoForeignDeploymentInProgress({ pages, ownIds })
      }
    })
    log(`Backfilled ${day.date}: ${built.fileCount} files, ${uploadedCount} uploaded, deployments ${deployments.map((d) => d.branch).join(', ')}`)
    results.push({
      date: day.date,
      action,
      status: 'published',
      fileCount: built.fileCount,
      uploadedCount,
      deployments: deployments.map(({ branch, id }) => ({ branch, id }))
    })
  }
  return results
}

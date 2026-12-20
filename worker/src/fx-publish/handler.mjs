// Request and cron handlers for `resplit-fx-publish`. Kept apart from
// entry.mjs (which needs wrangler's Text rule for country.json) so tests can
// run the real handler through Sentry.withSentry.
import * as Sentry from '@sentry/cloudflare'
import { toDateStringUTC } from './build.mjs'
import { createPagesClient } from './pages-upload.mjs'
import {
  hostStateSummary,
  probePublishedHosts,
  publishedDatesFromProbe,
  publishedHosts,
  runDailyPublish
} from './publisher.mjs'
import { createFetchJson } from './reconcile.mjs'
import {
  DAY_UNPUBLISHED_HOUR_UTC,
  UPSTREAM_OVERDUE_HOUR_UTC,
  createPublishMonitoring
} from './monitoring.mjs'

const DEFAULT_ASSET_BASE_URL = 'https://resplit-currency-api.pages.dev'

export function createHandler({
  countryJsonText,
  skeletonPackage,
  fetchImpl = (...args) => fetch(...args),
  sentrySdk = Sentry,
  sleep,
  writeLine,
  clock = () => new Date()
}) {
  // Isolate-scoped day+signal alarm state: prevents duplicate pages on repeated
  // 12:00 / 23:00 runs once Sentry delivery is confirmed, while allowing retry
  // when a previous delivery was unconfirmed.
  const alarmStates = new Map()

  async function emitIdempotentAlarm({ monitoring, day, signal, error, context }) {
    const key = `${day}:${signal}`
    if (alarmStates.get(key) === 'confirmed') return false
    alarmStates.set(key, 'pending')
    const confirmed = await monitoring.capture({ signal, error, context })
    if (confirmed) {
      alarmStates.set(key, 'confirmed')
    }
    return confirmed
  }

  function publishFromEnv(env, { now, monitoring, telemetry }) {
    return runDailyPublish({
      now,
      fetchImpl,
      assetBaseUrl: env.ASSET_BASE_URL || DEFAULT_ASSET_BASE_URL,
      productionBranch: env.PAGES_PRODUCTION_BRANCH || 'main',
      countryJsonText,
      skeletonPackage,
      dryRun: env.FX_PUBLISH_DRY_RUN === '1',
      createPages: () => createPagesClient({
        accountId: env.CLOUDFLARE_ACCOUNT_ID,
        apiToken: env.CLOUDFLARE_PAGES_API_TOKEN,
        projectName: env.PAGES_PROJECT_NAME || 'resplit-currency-api',
        fetchImpl,
        ...(sleep ? { sleep } : {})
      }),
      ...(sleep ? { sleep } : {}),
      telemetry,
      capture: monitoring.capture,
      log: (message) => monitoring.log('info', 'currency_publish_progress', { message }),
      warn: (message) => monitoring.log('warn', 'currency_publish_warning', { message })
    })
  }

  async function reconcileFinalDayAlarm({ env, monitoring, outcome, publishDate, scheduledHourUtc, telemetry, errorMessage }) {
    const assetBaseUrl = env.ASSET_BASE_URL || DEFAULT_ASSET_BASE_URL
    const { productionOrigin, pagesHost } = publishedHosts(assetBaseUrl)
    const probe = await probePublishedHosts({
      fetchJson: createFetchJson(fetchImpl),
      productionOrigin,
      pagesHost,
      publishDate,
      verifyQuote: true
    })
    const served = publishedDatesFromProbe(probe)
    const states = hostStateSummary(probe)
    telemetry.served = served
    telemetry.hostStates = states

    if (states.production === 'serving_today' && states.latest === 'serving_today' && states.dated === 'serving_today') {
      return
    }

    const hostDetail = `production=${states.production}(${served.production ?? 'none'}), latest=${states.latest}(${served.latest ?? 'none'}), dated=${states.dated}(${served.dated ?? 'none'})`
    const context = {
      workflow: 'daily_publish',
      publish_date: publishDate,
      scheduled_hour_utc: scheduledHourUtc,
      outcome,
      upstream_date: telemetry.upstreamDate ?? null,
      served_production: served.production ?? null,
      served_latest: served.latest ?? null,
      served_dated: served.dated ?? null,
      production_state: states.production,
      latest_state: states.latest,
      dated_state: states.dated
    }

    if (states.production === 'serving_today') {
      await emitIdempotentAlarm({
        monitoring,
        day: publishDate,
        signal: 'fx_readback_unconfirmed',
        error: new Error(
          `FX production quote for ${publishDate} is readable at ${formatUtcHour(DAY_UNPUBLISHED_HOUR_UTC)}, but alias readback is incomplete (${hostDetail})`
        ),
        context
      })
      return
    }

    if (outcome === 'published_unconfirmed') {
      await emitIdempotentAlarm({
        monitoring,
        day: publishDate,
        signal: 'fx_readback_unconfirmed',
        error: new Error(
          `FX publish for ${publishDate} was accepted by Pages but readback is still unconfirmed at ${formatUtcHour(DAY_UNPUBLISHED_HOUR_UTC)} (${hostDetail})`
        ),
        context
      })
      return
    }

    const reasonSuffix = errorMessage ? `: ${errorMessage}` : ''
    await emitIdempotentAlarm({
      monitoring,
      day: publishDate,
      signal: 'fx_day_unpublished',
      error: new Error(
        `FX rates for ${publishDate} were not published by ${formatUtcHour(DAY_UNPUBLISHED_HOUR_UTC)} (outcome=${outcome}${reasonSuffix}; ${hostDetail})`
      ),
      context
    })
  }

  return {
    async scheduled(controller, env) {
      const monitoring = createPublishMonitoring(env, sentrySdk, writeLine ? { writeLine } : {})
      const now = new Date(controller.scheduledTime)
      const publishDate = toDateStringUTC(now)
      const scheduledHourUtc = now.getUTCHours()
      const dryRun = env.FX_PUBLISH_DRY_RUN === '1'
      const startedAt = Date.now()
      const telemetry = {}
      // A dry run publishes nothing, so it must not tell the daily-publish monitor it did.
      const checkInId = monitoring.enabled && !dryRun ? monitoring.startCheckIn() : null
      let status = 'error'
      let outcome = 'failed'
      let errorMessage = null
      let result = null
      try {
        result = await publishFromEnv(env, { now, monitoring, telemetry })
        outcome = result.status
        monitoring.log('info', 'currency_publish_ok', { cron: controller.cron, ...summarize(result) })
        status = 'ok'
        if (!dryRun) {
          if (scheduledHourUtc === UPSTREAM_OVERDUE_HOUR_UTC && outcome === 'waiting_for_upstream') {
            const priorDate = telemetry.served?.production || telemetry.upstreamDate || 'unknown'
            await emitIdempotentAlarm({
              monitoring,
              day: publishDate,
              signal: 'fx_upstream_overdue',
              error: new Error(
                `FX table for ${publishDate} still not posted by er-api at ${formatUtcHour(UPSTREAM_OVERDUE_HOUR_UTC)}; serving ${priorDate}`
              ),
              context: {
                workflow: 'daily_publish',
                publish_date: publishDate,
                scheduled_hour_utc: scheduledHourUtc,
                upstream_date: telemetry.upstreamDate ?? null,
                served_production: telemetry.served?.production ?? null
              }
            })
          } else if (scheduledHourUtc === DAY_UNPUBLISHED_HOUR_UTC && outcome !== 'published' && outcome !== 'already_published') {
            await reconcileFinalDayAlarm({
              env,
              monitoring,
              outcome,
              publishDate,
              scheduledHourUtc,
              telemetry,
              errorMessage: null
            })
          }
        }
      } catch (error) {
        errorMessage = error instanceof Error ? error.message : String(error)
        if (!dryRun && scheduledHourUtc === DAY_UNPUBLISHED_HOUR_UTC) {
          await reconcileFinalDayAlarm({
            env,
            monitoring,
            outcome: 'failed',
            publishDate,
            scheduledHourUtc,
            telemetry,
            errorMessage
          })
        }
        throw error
      } finally {
        monitoring.log(
          outcomeLogLevel(outcome),
          'fx_publish_run',
          buildRunOutcomeFields({
            outcome,
            publishDate: result?.publishDate || publishDate,
            trigger: 'cron',
            cron: controller.cron,
            scheduledHourUtc,
            durationMs: Math.max(0, Date.now() - startedAt),
            telemetry,
            error: errorMessage
          })
        )
        if (checkInId) {
          await monitoring.finishCheckIn({
            checkInId,
            status,
            duration: Number(((Date.now() - startedAt) / 1000).toFixed(3))
          })
        } else {
          await monitoring.flush()
        }
      }
    },

    // Manual recovery run for an authorized operator. Without the secret the
    // route does not exist. Same idempotent path as the cron.
    async fetch(request, env) {
      const url = new URL(request.url)
      const secret = env.PUBLISH_TRIGGER_SECRET
      if (!secret || url.pathname !== '/run' || request.method !== 'POST') {
        return notFound()
      }
      if (!(await secretMatches(request.headers.get('authorization'), `Bearer ${secret}`))) {
        return notFound()
      }
      const monitoring = createPublishMonitoring(env, sentrySdk, writeLine ? { writeLine } : {})
      const now = clock()
      const publishDate = toDateStringUTC(now)
      const startedAt = Date.now()
      const telemetry = {}
      let outcome = 'failed'
      let errorMessage = null
      let result = null
      try {
        result = await publishFromEnv(env, { now, monitoring, telemetry })
        outcome = result.status
        monitoring.log('info', 'currency_publish_ok', { trigger: 'manual', ...summarize(result) })
        return Response.json(summarize(result), { headers: { 'Cache-Control': 'no-store' } })
      } catch (error) {
        errorMessage = error instanceof Error ? error.message : String(error)
        return Response.json(
          { status: 'failed', error: errorMessage },
          { status: 500, headers: { 'Cache-Control': 'no-store' } }
        )
      } finally {
        monitoring.log(
          outcomeLogLevel(outcome),
          'fx_publish_run',
          buildRunOutcomeFields({
            outcome,
            publishDate: result?.publishDate || publishDate,
            trigger: 'manual',
            durationMs: Math.max(0, Date.now() - startedAt),
            telemetry,
            error: errorMessage
          })
        )
        await monitoring.flush()
      }
    }
  }
}

function formatUtcHour(hour) {
  return `${String(hour).padStart(2, '0')}:00 UTC`
}

function outcomeLogLevel(outcome) {
  if (outcome === 'failed') return 'error'
  if (outcome === 'waiting_for_upstream' || outcome === 'published_unconfirmed') return 'warn'
  return 'info'
}

function buildRunOutcomeFields({
  outcome,
  publishDate,
  trigger,
  cron,
  scheduledHourUtc,
  durationMs,
  telemetry,
  error
}) {
  const served = telemetry?.served || null
  return {
    outcome,
    publish_date: publishDate,
    trigger,
    ...(cron ? { cron } : {}),
    ...(scheduledHourUtc !== undefined ? { scheduled_hour_utc: scheduledHourUtc } : {}),
    duration_ms: durationMs,
    ...(telemetry?.upstreamDate !== undefined ? { upstream_date: telemetry.upstreamDate } : {}),
    ...(telemetry?.upstreamLastUpdateUtc !== undefined ? { upstream_last_update_utc: telemetry.upstreamLastUpdateUtc } : {}),
    ...(telemetry?.upstreamNextUpdateUtc !== undefined ? { upstream_next_update_utc: telemetry.upstreamNextUpdateUtc } : {}),
    ...(telemetry?.upstreamAgeHours !== undefined ? { upstream_age_hours: telemetry.upstreamAgeHours } : {}),
    ...(telemetry?.secondaryDate !== undefined ? { secondary_date: telemetry.secondaryDate } : {}),
    ...(telemetry?.fileCount !== undefined ? { file_count: telemetry.fileCount } : {}),
    ...(telemetry?.uploadedCount !== undefined ? { uploaded_count: telemetry.uploadedCount } : {}),
    ...(served?.production !== undefined ? { served_production: served.production } : {}),
    ...(served?.latest !== undefined ? { served_latest: served.latest } : {}),
    ...(served?.dated !== undefined ? { served_dated: served.dated } : {}),
    ...(outcome === 'failed' && error ? { error } : {})
  }
}

function notFound() {
  return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } })
}

function summarize(result) {
  const { status, publishDate, upstreamDate, fileCount, uploadedCount, deployments } = result
  return {
    status,
    publishDate,
    ...(upstreamDate !== undefined && upstreamDate !== null ? { upstreamDate } : {}),
    ...(fileCount !== undefined ? { fileCount } : {}),
    ...(uploadedCount !== undefined ? { uploadedCount } : {}),
    ...(deployments ? { deployments: deployments.map(({ branch, id }) => ({ branch, id })) } : {})
  }
}

// Compare SHA-256 digests in constant time, so neither length nor a matching
// prefix of the bearer leaks through timing.
async function secretMatches(provided, expected) {
  if (typeof provided !== 'string') return false
  const encoder = new TextEncoder()
  const [left, right] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(provided)),
    crypto.subtle.digest('SHA-256', encoder.encode(expected))
  ])
  const a = new Uint8Array(left)
  const b = new Uint8Array(right)
  let diff = 0
  for (let index = 0; index < a.length; index += 1) diff |= a[index] ^ b[index]
  return diff === 0
}

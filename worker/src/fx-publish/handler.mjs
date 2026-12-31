// Request and cron handlers for `resplit-fx-publish` (compact R2 architecture).
// Runs hourly 01:00-23:00 UTC against `env.FX_ARCHIVE` (R2 bucket `resplit-fx-archive`).
// No Cloudflare Pages API tokens, no 1,471-file blast, no 24x5s readback polling.
import * as Sentry from '@sentry/cloudflare'
import { createR2ArchiveStore } from '../fx-store.mjs'
import {
  runCompactDailyPublish,
  toDateStringUTC,
} from './compact-publish.mjs'
import {
  DAY_UNPUBLISHED_HOUR_UTC,
  UPSTREAM_OVERDUE_HOUR_UTC,
  createPublishMonitoring,
} from './monitoring.mjs'

export function createHandler({
  fetchImpl = (...args) => fetch(...args),
  createStore = (env) => createR2ArchiveStore(env.FX_ARCHIVE),
  sentrySdk = Sentry,
  writeLine,
  clock = () => new Date(),
} = {}) {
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
    return runCompactDailyPublish({
      now,
      fetchImpl,
      store: createStore(env),
      dryRun: env.FX_PUBLISH_DRY_RUN === '1',
      enablePrivateErApiCheck: env.FX_ENABLE_ER_API_CROSS_CHECK === '1',
      telemetry,
      capture: monitoring.capture,
      log: (message) => monitoring.log('info', 'currency_publish_progress', { message }),
      warn: (message) => monitoring.log('warn', 'currency_publish_warning', { message }),
    })
  }

  async function reconcileFinalDayAlarm({ env, monitoring, outcome, publishDate, scheduledHourUtc, telemetry, errorMessage }) {
    const store = createStore(env)
    let servedDate = null
    try {
      const manifestResult = await store.readManifest()
      const manifest = manifestResult?.manifest ?? null
      servedDate = manifest?.latestDate ?? null
      if (servedDate === publishDate) {
        const latest = await store.readLatest({ expectedSha256: manifest.latestSha256 ?? null })
        if (latest?.date === publishDate && Number.isFinite(latest.rates?.usd) && latest.rates.usd > 0) {
          telemetry.served = { production: publishDate }
          return
        }
      }
    } catch {
      servedDate = null
    }

    telemetry.served = { production: servedDate }
    const reasonSuffix = errorMessage ? `: ${errorMessage}` : ''
    await emitIdempotentAlarm({
      monitoring,
      day: publishDate,
      signal: 'fx_day_unpublished',
      error: new Error(
        `FX rates for ${publishDate} were not published to R2 by ${formatUtcHour(DAY_UNPUBLISHED_HOUR_UTC)} (outcome=${outcome}${reasonSuffix}; served=${servedDate ?? 'none'})`
      ),
      context: {
        workflow: 'daily_publish',
        publish_date: publishDate,
        scheduled_hour_utc: scheduledHourUtc,
        outcome,
        upstream_date: telemetry.upstreamDate ?? null,
        served_production: servedDate,
      },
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
                `FX table for ${publishDate} still not posted by Frankfurter v2 at ${formatUtcHour(UPSTREAM_OVERDUE_HOUR_UTC)}; serving ${priorDate}`
              ),
              context: {
                workflow: 'daily_publish',
                publish_date: publishDate,
                scheduled_hour_utc: scheduledHourUtc,
                upstream_date: telemetry.upstreamDate ?? null,
                lagged_currencies: telemetry.laggedCurrencies ?? [],
                served_production: telemetry.served?.production ?? null,
              },
            })
          } else if (scheduledHourUtc === DAY_UNPUBLISHED_HOUR_UTC && outcome !== 'published' && outcome !== 'already_published') {
            await reconcileFinalDayAlarm({
              env,
              monitoring,
              outcome,
              publishDate,
              scheduledHourUtc,
              telemetry,
              errorMessage: null,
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
            errorMessage,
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
            error: errorMessage,
          })
        )
        if (checkInId) {
          await monitoring.finishCheckIn({
            checkInId,
            status,
            duration: Number(((Date.now() - startedAt) / 1000).toFixed(3)),
          })
        } else {
          await monitoring.flush()
        }
      }
    },

    async fetch(request, env) {
      const url = new URL(request.url)
      const secret = typeof env?.PUBLISH_TRIGGER_SECRET === 'string' ? env.PUBLISH_TRIGGER_SECRET : ''
      if (!secret || secret.trim().length === 0 || url.pathname !== '/run' || request.method !== 'POST') {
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
            error: errorMessage,
          })
        )
        await monitoring.flush()
      }
    },
  }
}

function formatUtcHour(hour) {
  return `${String(hour).padStart(2, '0')}:00 UTC`
}

function outcomeLogLevel(outcome) {
  if (outcome === 'failed') return 'error'
  if (outcome === 'waiting_for_upstream') return 'warn'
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
  error,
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
    ...(telemetry?.fileCount !== undefined ? { object_count: telemetry.fileCount } : {}),
    ...(telemetry?.totalBytes !== undefined ? { total_bytes: telemetry.totalBytes } : {}),
    ...(telemetry?.uploadedCount !== undefined ? { uploaded_count: telemetry.uploadedCount } : {}),
    ...(served?.production !== undefined ? { served_production: served.production } : {}),
    ...(outcome === 'failed' && error ? { error } : {}),
  }
}

function notFound() {
  return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } })
}

function summarize(result) {
  const { status, publishDate, upstreamDate, objectCount, totalBytes, snapshotBytes, sha256 } = result
  return {
    status,
    publishDate,
    ...(upstreamDate !== undefined && upstreamDate !== null ? { upstreamDate } : {}),
    ...(objectCount !== undefined ? { objectCount } : {}),
    ...(totalBytes !== undefined ? { totalBytes } : {}),
    ...(snapshotBytes !== undefined ? { snapshotBytes } : {}),
    ...(sha256 ? { sha256 } : {}),
  }
}

async function secretMatches(provided, expected) {
  if (typeof provided !== 'string') return false
  const encoder = new TextEncoder()
  const [left, right] = await Promise.all([
    crypto.subtle.digest('SHA-256', encoder.encode(provided)),
    crypto.subtle.digest('SHA-256', encoder.encode(expected)),
  ])
  const a = new Uint8Array(left)
  const b = new Uint8Array(right)
  let diff = 0
  for (let index = 0; index < a.length; index += 1) diff |= a[index] ^ b[index]
  return diff === 0
}

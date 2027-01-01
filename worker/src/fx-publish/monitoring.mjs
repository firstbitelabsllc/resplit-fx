// Sentry and log reporting for the Cloudflare daily FX publisher. Same
// surface, tags, signal names, `[FX_PUBLISH]` log prefix and cron monitor slug
// as scripts/sentry-monitoring.js, so existing Sentry issues, the daily-publish
// monitor and Grafana/Loki queries keep working after the move off Actions.
const SURFACE = 'resplit-currency-api'
const WORKFLOW = 'daily_publish'

export const UPSTREAM_OVERDUE_HOUR_UTC = 12
export const DAY_UNPUBLISHED_HOUR_UTC = 23

export const DAILY_PUBLISH_MONITOR_SLUG = 'resplit-currency-api-daily-publish'
// The monitor means "the job ran and did not break": each hourly run
// (01:00 to 23:00 UTC) checks in `ok` unless the publisher itself breaks.
// Whether today's table is late or lost is paged separately by
// `fx_upstream_overdue` (at UPSTREAM_OVERDUE_HOUR_UTC), `fx_day_unpublished`
// (at DAY_UNPUBLISHED_HOUR_UTC when waiting or failed), and
// `fx_readback_unconfirmed` (at DAY_UNPUBLISHED_HOUR_UTC when Pages accepted
// the deploy but public readback never converged).
export const DAILY_PUBLISH_MONITOR_CONFIG = {
  schedule: { type: 'crontab', value: '0 1-23 * * *' },
  checkinMargin: 30,
  maxRuntime: 15,
  timezone: 'UTC',
  failureIssueThreshold: 1,
  recoveryThreshold: 1
}

export function createPublishMonitoring(env, sdk, { writeLine = defaultWriteLine } = {}) {
  const dsn = typeof env?.SENTRY_DSN === 'string' ? env.SENTRY_DSN.trim() : ''
  const enabled = dsn.length > 0 && Boolean(sdk && typeof sdk === 'object')
  const explicitRelease = typeof env?.SENTRY_RELEASE === 'string' ? env.SENTRY_RELEASE.trim() : ''
  const cfVersionId = typeof env?.CF_VERSION_METADATA?.id === 'string' ? env.CF_VERSION_METADATA.id.trim() : ''
  const runtime = {
    surface: SURFACE,
    runtime: 'worker',
    environment: (typeof env?.SENTRY_ENVIRONMENT === 'string' && env.SENTRY_ENVIRONMENT.trim()) || 'production',
    release: explicitRelease || cfVersionId || null,
    workflow: WORKFLOW
  }

  function log(level, signal, context = {}) {
    const payload = Object.fromEntries(
      Object.entries({
        timestamp: new Date().toISOString(),
        ...runtime,
        'monitoring.domain': 'fx',
        'monitoring.signal': signal,
        ...context
      }).filter(([, value]) => value !== undefined && value !== null)
    )
    try {
      writeLine(level, `[FX_PUBLISH] ${JSON.stringify(payload)}`)
    } catch {
      // Telemetry never decides whether rates publish.
    }
  }

  async function capture({ signal, error, message, level = 'error', context = {} }) {
    const normalizedError = error instanceof Error ? error : error ? new Error(String(error)) : null
    const normalizedContext = {
      ...runtime,
      'monitoring.domain': 'fx',
      'monitoring.signal': signal,
      ...(normalizedError ? { error: normalizedError.message } : {}),
      ...context
    }
    log(level, signal, normalizedContext)
    if (!enabled) return false
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      let reason = 'flush_unconfirmed'
      try {
        sdk.withScope((scope) => {
          scope.setLevel(level)
          scope.setTag('surface', SURFACE)
          scope.setTag('monitoring.domain', 'fx')
          scope.setTag('monitoring.signal', signal)
          scope.setTag('workflow', String(context.workflow || WORKFLOW))
          scope.setTag('runtime', 'worker')
          scope.setContext('monitoring', normalizedContext)
          if (normalizedError) {
            sdk.captureException(normalizedError)
          } else {
            sdk.captureMessage(message || signal)
          }
        })
        const flushed = await sdk.flush(2_000)
        if (flushed === true) return true
      } catch {
        reason = 'sdk_error'
      }
      log(attempt === 1 ? 'warn' : 'error', attempt === 1 ? 'sentry_capture_retry' : 'sentry_delivery_unconfirmed', {
        original_signal: signal,
        attempt,
        reason
      })
    }
    return false
  }

  function startCheckIn() {
    if (!enabled) return null
    try {
      return sdk.captureCheckIn(
        { monitorSlug: DAILY_PUBLISH_MONITOR_SLUG, status: 'in_progress' },
        DAILY_PUBLISH_MONITOR_CONFIG
      )
    } catch {
      log('error', 'sentry_checkin_unconfirmed', {
        monitor_slug: DAILY_PUBLISH_MONITOR_SLUG,
        status: 'in_progress',
        attempt: 1,
        reason: 'sdk_error'
      })
      return null
    }
  }

  async function finishCheckIn({ checkInId, status, duration }) {
    if (!enabled || !checkInId) return false
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      let reason = 'flush_unconfirmed'
      try {
        const payload = {
          checkInId,
          monitorSlug: DAILY_PUBLISH_MONITOR_SLUG,
          status
        }
        if (typeof duration === 'number' && Number.isFinite(duration)) {
          payload.duration = Math.max(0, duration)
        }
        sdk.captureCheckIn(payload)
        const flushed = await sdk.flush(2_000)
        if (flushed === true) return true
      } catch {
        reason = 'sdk_error'
      }
      log(attempt === 1 ? 'warn' : 'error', attempt === 1 ? 'sentry_checkin_retry' : 'sentry_checkin_unconfirmed', {
        monitor_slug: DAILY_PUBLISH_MONITOR_SLUG,
        status,
        attempt,
        reason
      })
    }
    return false
  }

  async function flush() {
    if (!enabled) return false
    try {
      const flushed = await sdk.flush(2_000)
      if (flushed !== true) {
        log('warn', 'sentry_flush_unconfirmed', { reason: 'flush_unconfirmed' })
        return false
      }
      return true
    } catch {
      log('warn', 'sentry_flush_unconfirmed', { reason: 'sdk_error' })
      return false
    }
  }

  return { enabled, log, capture, startCheckIn, finishCheckIn, flush }
}

function defaultWriteLine(level, line) {
  if (level === 'error') console.error(line)
  else if (level === 'warn') console.warn(line)
  else console.log(line)
}

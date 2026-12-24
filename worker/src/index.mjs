import * as Sentry from '@sentry/cloudflare'
import {
  buildFxHistoryResponse,
  buildFxQuoteResponse,
} from './fx-contract.mjs'
import {
  buildFxCoverageReport,
  summarizeFxCoverageReport,
} from './fx-diagnostics.mjs'
import {
  isAuthorizedCronRequest,
  runFxCanary,
} from './fx-canary.mjs'
import {
  errorResponse,
  jsonResponse,
} from './http.mjs'
import {
  createCachedArchiveStore,
  createR2ArchiveStore,
} from './fx-store.mjs'
import {
  captureFxCanaryIncident,
  captureFxCoverageFailure,
  captureFxCoverageMismatch,
  captureFxRouteFailure,
  finishFxCanaryCheckIn,
  getSentryWorkerOptions,
  logFxMonitoringEvent,
  resolveWorkerRelease,
  startFxCanaryCheckIn,
} from './monitoring.mjs'
import { attachRequestCorrelationHeaders, resolveRequestId } from './request-id.mjs'
import { observeRequest, withFallbackLeg } from './request-observability.mjs'

const ASSET_BASE_URL = 'https://fx-archive.resplit.app'
const DEFAULT_STORAGE_FORMAT = 'compact'
const QUOTE_HISTORY_CACHE_CONTROL = 'public, s-maxage=3600, stale-while-revalidate=86400'
const r2StoreCache = new WeakMap()

function resolveFxStoreOptions(env, { bypassCache = false } = {}) {
  const explicitFormat = String(env?.FX_STORAGE_FORMAT || '').trim().toLowerCase()
  // Explicit `FX_STORAGE_FORMAT=legacy` overrides even a bound `FX_ARCHIVE` R2 bucket
  // so operators have an instant env-var rollback without unbinding R2.
  if (explicitFormat === 'legacy') {
    return {
      baseUrl: env?.ASSET_BASE_URL || ASSET_BASE_URL,
      storageFormat: 'legacy',
    }
  }
  if (env?.FX_ARCHIVE && typeof env.FX_ARCHIVE.get === 'function') {
    if (bypassCache || env.FX_DISABLE_ISOLATE_CACHE === '1') {
      return { store: createR2ArchiveStore(env.FX_ARCHIVE), storageFormat: 'compact' }
    }
    let cached = r2StoreCache.get(env.FX_ARCHIVE)
    if (!cached) {
      cached = createCachedArchiveStore(createR2ArchiveStore(env.FX_ARCHIVE))
      r2StoreCache.set(env.FX_ARCHIVE, cached)
    }
    return { store: cached, storageFormat: 'compact' }
  }
  const storageFormat = explicitFormat === 'compact'
    ? 'compact'
    : DEFAULT_STORAGE_FORMAT
  return {
    baseUrl: env?.ASSET_BASE_URL || ASSET_BASE_URL,
    storageFormat,
  }
}

/**
 * @template T
 * @param {() => T | Promise<T>} operation
 * @param {T} fallback
 * @returns {Promise<T>}
 */
async function runMonitoringBestEffort(operation, fallback) {
  try {
    return await operation()
  } catch {
    return fallback
  }
}

/**
 * @param {'log' | 'warn' | 'error'} method
 * @param {...unknown} args
 */
function writeConsoleBestEffort(method, ...args) {
  try {
    console[method](...args)
  } catch {
    return
  }
}

const handler = {
  /**
   * @param {Request} request
   * @param {Record<string, string | undefined>} env
   * @param {ExecutionContext} ctx
   */
  async fetch(request, env, ctx) {
    return handleRequest(request, env, ctx)
  },
  /**
   * Daily FX canary (13:00 UTC via wrangler.jsonc triggers.crons). The platform
   * invokes this directly, so CRON_SECRET auth stays HTTP-route-only.
   * Sentry.withSentry instruments scheduled invocations; a throw marks the run failed.
   *
   * @param {ScheduledController} controller
   * @param {Record<string, string | undefined>} env
   * @param {ExecutionContext} _ctx
   */
  async scheduled(controller, env, _ctx) {
    const requestId = `sched-${crypto.randomUUID()}`
    writeConsoleBestEffort('log', `[FX_CANARY] trigger=scheduled cron=${controller.cron} requestId=${requestId}`)
    await runScheduledFxCanary(env, { requestId })
  },
}

export default Sentry.withSentry(getSentryWorkerOptions, handler)

/**
 * @param {Request} request
 * @param {Record<string, string | undefined>} env
 * @param {ExecutionContext} [_ctx]
 * @returns {Promise<Response>}
 */
export async function handleRequest(request, env, _ctx) {
  return observeRequest(request, correlated => dispatchRequest(correlated, env))
}

async function dispatchRequest(request, env) {
  const url = new URL(request.url)

  switch (url.pathname) {
  case '/health':
    return handleHealth(request, env)
  case '/quote':
    return handleQuote(request, env)
  case '/history':
    return handleHistory(request, env)
  case '/coverage':
    return handleCoverage(request, env)
  case '/cron/fx-canary':
    return handleFxCanary(request, env)
  default:
    return errorResponse('NOT_FOUND', 'Route not found', 404, resolveRequestId(request), {
      'Cache-Control': 'no-store',
    })
  }
}

function handleHealth(request, env) {
  const requestId = resolveRequestId(request)
  const headers = {
    'Cache-Control': 'no-store',
  }

  if (request.method === 'HEAD') {
    const response = new Response(null, {
      status: 200,
      headers,
    })
    return attachRequestCorrelationHeaders(response, requestId)
  }

  if (request.method !== 'GET') {
    return errorResponse('METHOD_NOT_ALLOWED', 'Expected GET or HEAD', 405, requestId, {
      ...headers,
      Allow: 'GET, HEAD',
    })
  }

  const environment = typeof env.SENTRY_ENVIRONMENT === 'string' ? env.SENTRY_ENVIRONMENT.trim() : ''
  return jsonResponse({
    ok: true,
    service: 'resplit-currency-api',
    environment: environment || 'unknown',
    release: resolveWorkerRelease(env) || 'resplit-fx',
    timestamp: new Date().toISOString(),
  }, {
    requestId,
    headers,
  })
}

function rejectDisallowedMethod(request, allowedMethods, requestId) {
  if (allowedMethods.includes(request.method)) {
    return null
  }
  return errorResponse(
    'METHOD_NOT_ALLOWED',
    `Expected ${allowedMethods.join(' or ')}`,
    405,
    requestId,
    {
      'Cache-Control': 'no-store',
      Allow: allowedMethods.join(', '),
    }
  )
}

function finalizeReadResponse(request, response) {
  if (request.method !== 'HEAD') {
    return response
  }
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  })
}

async function handleQuote(request, env) {
  const startedAt = performance.now()
  const url = new URL(request.url)
  const requestId = resolveRequestId(request)
  const methodError = rejectDisallowedMethod(request, ['GET', 'HEAD'], requestId)
  if (methodError) return methodError

  const from = url.searchParams.get('from')
  const to = url.searchParams.get('to')
  const date = url.searchParams.get('date')

  logFxMonitoringEvent('info', {
    signal: 'quote_entry',
    route: 'quote',
    requestId,
    from,
    to,
    requestedDate: date,
  }, env)

  if (!from || !to || !date) {
    return finalizeReadResponse(request, errorResponse(
      'INVALID_QUERY',
      'Expected from, to, and date query params',
      400,
      requestId,
      { 'Cache-Control': 'no-store' }
    ))
  }

  try {
    const response = await buildFxQuoteResponse({
      from,
      to,
      date,
      ...resolveFxStoreOptions(env),
    })
    if (response.resolutionKind !== 'exact') {
      logFxMonitoringEvent('warn', {
        signal: `${response.resolutionKind}_used`,
        source: 'fx-quote-route',
        route: 'quote',
        requestId,
        from: response.from,
        to: response.to,
        requestedDate: response.requestedDate,
        resolvedDate: response.resolvedDate,
        resolutionKind: response.resolutionKind,
      }, env)
    }
    logFxMonitoringEvent('info', {
      signal: 'quote_done',
      source: 'fx-quote-route',
      route: 'quote',
      requestId,
      status: 200,
      from: response.from,
      to: response.to,
      requestedDate: response.requestedDate,
      resolvedDate: response.resolvedDate,
      resolutionKind: response.resolutionKind,
      stale: response.resolvedDate < response.requestedDate,
      duration_ms: Math.round(performance.now() - startedAt),
    }, env)
    return withFallbackLeg(finalizeReadResponse(request, jsonResponse(response, {
      requestId,
      headers: {
        'Cache-Control': QUOTE_HISTORY_CACHE_CONTROL,
      },
    })), response.resolutionKind)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message.startsWith('Invalid ')) {
      return finalizeReadResponse(request, errorResponse('INVALID_QUERY', message, 400, requestId, {
        'Cache-Control': 'no-store',
      }))
    }

    await runMonitoringBestEffort(() => captureFxRouteFailure(error, {
      route: 'quote',
      signal: 'worker_route_exception',
      requestId,
      from,
      to,
      requestedDate: date,
    }, env), false)
    return finalizeReadResponse(request, errorResponse('FX_QUOTE_FAILED', message, 502, requestId, {
      'Cache-Control': 'no-store',
    }))
  }
}

async function handleHistory(request, env) {
  const url = new URL(request.url)
  const requestId = resolveRequestId(request)
  const methodError = rejectDisallowedMethod(request, ['GET', 'HEAD'], requestId)
  if (methodError) return methodError

  const from = url.searchParams.get('from')
  const to = url.searchParams.get('to')
  const start = url.searchParams.get('start')
  const end = url.searchParams.get('end')

  logFxMonitoringEvent('info', {
    signal: 'history_entry',
    route: 'history',
    requestId,
    from,
    to,
    start,
    end,
  }, env)

  if (!from || !to || !start || !end) {
    return finalizeReadResponse(request, errorResponse(
      'INVALID_QUERY',
      'Expected from, to, start, and end query params',
      400,
      requestId,
      { 'Cache-Control': 'no-store' }
    ))
  }

  try {
    const response = await buildFxHistoryResponse({
      from,
      to,
      start,
      end,
      ...resolveFxStoreOptions(env),
    })
    return finalizeReadResponse(request, jsonResponse(response, {
      requestId,
      headers: {
        'Cache-Control': QUOTE_HISTORY_CACHE_CONTROL,
      },
    }))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message.startsWith('Invalid ')) {
      return finalizeReadResponse(request, errorResponse('INVALID_QUERY', message, 400, requestId, {
        'Cache-Control': 'no-store',
      }))
    }

    await runMonitoringBestEffort(() => captureFxRouteFailure(error, {
      route: 'history',
      signal: 'worker_route_exception',
      requestId,
      from,
      to,
      start,
      end,
    }, env), false)
    return finalizeReadResponse(request, errorResponse('FX_HISTORY_FAILED', message, 502, requestId, {
      'Cache-Control': 'no-store',
    }))
  }
}

async function handleCoverage(request, env) {
  const url = new URL(request.url)
  const requestId = resolveRequestId(request)
  const methodError = rejectDisallowedMethod(request, ['GET', 'HEAD'], requestId)
  if (methodError) return methodError

  const rawFrom = url.searchParams.get('from') ?? 'AED'
  const rawTo = url.searchParams.get('to') ?? 'USD'
  const rawAnchorDate = url.searchParams.get('anchorDate') ?? undefined
  const daysParam = url.searchParams.get('days')
  const trimmedDaysParam = daysParam?.trim()
  // Treat a missing, empty, or whitespace-only `days` param as the default window.
  // Without this, `?days=` or `?days=%20` coerces to 0 and clampDays silently floors
  // it to a 1-day window instead of the documented 30-day default. Non-empty invalid
  // values (e.g. `abc`, `5.5`) still flow through to clampDays, which 400s them.
  const rawDays = trimmedDaysParam ? Number(trimmedDaysParam) : 30

  logFxMonitoringEvent('info', {
    signal: 'coverage_entry',
    source: 'fx-coverage-route',
    route: 'coverage',
    requestId,
    from: rawFrom,
    to: rawTo,
    anchorDate: rawAnchorDate ?? 'today',
    requestedDays: rawDays,
  }, env)

  try {
    const report = await buildFxCoverageReport({
      from: rawFrom,
      to: rawTo,
      anchorDate: rawAnchorDate,
      days: rawDays,
      ...resolveFxStoreOptions(env, { bypassCache: true }),
    })
    const summary = summarizeFxCoverageReport(report)
    const line = `[FX_DIAGNOSTICS] step=done status=200 ${summary}`

    if (report.mismatchCount > 0) {
      writeConsoleBestEffort('warn', line)
      await runMonitoringBestEffort(
        () => captureFxCoverageMismatch(report, 'fx-coverage-route', requestId, env),
        false
      )
    } else {
      writeConsoleBestEffort('log', line)
      logFxMonitoringEvent('info', {
        signal: 'coverage_ok',
        source: 'fx-coverage-route',
        route: 'coverage',
        requestId,
        from: report.from,
        to: report.to,
        anchorDate: report.anchorDate,
        requestedDays: report.requestedDays,
        availableDays: report.historyCoverage.availableDays,
      }, env)
    }

    return finalizeReadResponse(request, jsonResponse(report, {
      requestId,
      headers: {
        'Cache-Control': 'no-store',
      },
    }))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const line = '[FX_DIAGNOSTICS] step=error error_class=FxCoverageException error_code=FX_COVERAGE_FAILED'

    if (message.startsWith('Invalid ') || message.startsWith('No history points available')) {
      writeConsoleBestEffort('warn', line)
      return finalizeReadResponse(request, errorResponse('INVALID_QUERY', message, 400, requestId, {
        'Cache-Control': 'no-store',
      }))
    }

    writeConsoleBestEffort('error', line)
    await runMonitoringBestEffort(() => captureFxCoverageFailure(error, {
      source: 'fx-coverage-route',
      from: rawFrom,
      to: rawTo,
      anchorDate: rawAnchorDate ?? new Date().toISOString().slice(0, 10),
      requestedDays: rawDays,
      requestId,
    }, env), false)
    return finalizeReadResponse(request, errorResponse('FX_DIAGNOSTICS_FAILED', message, 502, requestId, {
      'Cache-Control': 'no-store',
    }))
  }
}

async function handleFxCanary(request, env) {
  const requestId = resolveRequestId(request)
  const methodError = rejectDisallowedMethod(request, ['GET', 'POST'], requestId)
  if (methodError) return methodError

  if (!isAuthorizedCronRequest(request, env)) {
    writeConsoleBestEffort('warn', '[FX_CANARY] status=401 unauthorized')
    return errorResponse(
      'UNAUTHORIZED',
      'Missing or invalid cron authorization',
      401,
      requestId,
      { 'Cache-Control': 'no-store' }
    )
  }

  try {
    const report = await runScheduledFxCanary(env, { requestId })
    return jsonResponse(report, {
      status: report.ok ? 200 : 500,
      requestId,
      headers: {
        'Cache-Control': 'no-store',
      },
    })
  } catch {
    // runScheduledFxCanary already captured + logged the failure.
    return errorResponse('FX_CANARY_FAILED', 'FX canary failed', 500, requestId, {
      'Cache-Control': 'no-store',
    })
  }
}

/**
 * Runs the FX canary with its Sentry check-in + monitoring wiring. Shared by the
 * authorized HTTP route and the cron `scheduled` handler.
 *
 * @param {Record<string, string | undefined>} env
 * @param {{ requestId: string }} context
 */
async function runScheduledFxCanary(env, { requestId }) {
  const startedAt = Date.now()
  const checkInId = await runMonitoringBestEffort(() => startFxCanaryCheckIn(env), null)
  let checkInStatus = 'error'

  try {
    const report = await runFxCanary({
      ...resolveFxStoreOptions(env, { bypassCache: true }),
    })
    checkInStatus = report.ok ? 'ok' : 'error'

    logFxMonitoringEvent(report.ok ? 'info' : 'error', {
      signal: report.ok ? 'canary_ok' : 'canary_error',
      source: 'fx-canary-cron',
      route: 'cron_fx_canary',
      requestId,
      mismatchCount: report.mismatchCount,
      failureCount: report.failureCount,
      checkedAt: report.checkedAt,
    }, env)

    writeConsoleBestEffort(
      report.ok ? 'log' : 'error',
      `[FX_CANARY] status=${report.ok ? 200 : 500} ok=${report.ok} mismatchCount=${report.mismatchCount} failureCount=${report.failureCount}`
    )

    if (!report.ok) {
      await runMonitoringBestEffort(() => captureFxCanaryIncident(report, requestId, env), false)
    }

    return report
  } catch (error) {
    writeConsoleBestEffort('error', '[FX_CANARY] status=500 error_class=FxCanaryException error_code=FX_CANARY_FAILED')
    await runMonitoringBestEffort(() => captureFxRouteFailure(error, {
      route: 'cron_fx_canary',
      signal: 'canary_error',
      source: 'fx-canary-cron',
      from: 'MULTI',
      to: 'MULTI',
      anchorDate: new Date().toISOString().slice(0, 10),
      requestedDays: 30,
      requestId,
    }, env), false)
    throw error
  } finally {
    await runMonitoringBestEffort(
      () => finishFxCanaryCheckIn(
        checkInId,
        /** @type {'ok' | 'error'} */ (checkInStatus),
        startedAt,
        env
      ),
      false
    )
  }
}

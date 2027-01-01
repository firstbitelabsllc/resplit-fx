import * as Sentry from '@sentry/cloudflare'
import {
  isValidCorrelationId,
  REQUEST_ID_HEADER,
  RESPLIT_TRACE_ID_HEADER,
} from './request-id.mjs'

const SURFACE = 'resplit-currency-api'
let sentrySdk = Sentry
let rateLimitedMonitorDrops = 0
const terminalCheckInInFlight = new Map()
const terminalCheckInObservers = new Set()
const SENTRY_FLUSH_TIMEOUT_MS = 2_000
const FX_CANARY_MONITOR_SLUG = 'resplit-currency-api-fx-canary'
const SENTRY_TAG_VALUE_MAX_LENGTH = 200
const FX_CANARY_MONITOR_CONFIG = {
  schedule: {
    type: 'crontab',
    value: '0 13 * * *',
  },
  checkinMargin: 60,
  maxRuntime: 1,
  timezone: 'UTC',
  failureIssueThreshold: 1,
  recoveryThreshold: 1,
}

const DEFAULT_TRACES_SAMPLE_RATE = 0.05
const CORRELATION_HEADER_NAMES = new Set([REQUEST_ID_HEADER, RESPLIT_TRACE_ID_HEADER])
const CORRELATION_SPAN_ATTRIBUTES = new Set([
  'http.request.header.x_request_id',
  'http.request.header.x_resplit_trace_id',
])
// @sentry/cloudflare copies every inbound header except cookie into events,
// transactions and root-span attributes. Its client-IP strip compares
// Title-Case names against lowercase keys and never matches. Only these
// headers reach Sentry; each helps debug a request and carries no credential,
// device identifier, or client address. The Worker also drops sentry-trace
// and baggage (caller-controlled).
const SAFE_REQUEST_HEADER_NAMES = new Set([
  'user-agent',
  'content-type',
  'content-length',
  'cf-ray',
  'x-resplit-client-platform',
  'x-resplit-client-version',
  ...CORRELATION_HEADER_NAMES,
])
const SPAN_REQUEST_HEADER_PREFIX = 'http.request.header.'
const SPAN_RESPONSE_HEADER_PREFIX = 'http.response.header.'
const SAFE_SPAN_HEADER_ATTRIBUTE_NAMES = new Set(
  [...SAFE_REQUEST_HEADER_NAMES].map(name => `${SPAN_REQUEST_HEADER_PREFIX}${name.replace(/-/g, '_')}`)
)
const PUBLIC_ENV_KEY_PREFIX = /^(?:NEXT_)?PUBLIC_/i
const SENSITIVE_ENV_KEY_PATTERN = /(?:^|_)(?:SECRET|TOKEN|PASSWORD|PASSWD|AUTHORIZATION|CREDENTIAL|PEPPER|DSN|ACCOUNT_ID|API_KEY|PRIVATE_KEY|SIGNING_KEY|HMAC_KEY|SUBSCRIPTION_KEY|ENCRYPTION_KEY|ACCESS_KEY|AUTH_KEY|CLIENT_SECRET)(?:$|_)/i
const SENSITIVE_FIELD_KEY_PATTERN = /(?:authorization|proxy[-_]?authorization|cookie|set[-_]?cookie|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|bearer|secret|password|passwd|private[-_]?key|client[-_]?secret|subscription[-_]?key|attest[-_]?(?:key|assertion)|android[-_]?(?:install[-_]?id|integrity)|cf[-_]?connecting[-_]?ip|x[-_]?forwarded[-_]?for|x[-_]?real[-_]?ip|ip[-_]?address|remote[-_]?addr)/i
const BREADCRUMB_DROPPED_DATA_KEYS = new Set(['headers', 'request_headers', 'response_headers', 'cookies', 'body'])
const BREADCRUMB_URL_DATA_KEYS = new Set(['url', 'http.url', 'from', 'to'])
const MIN_ENV_SECRET_LENGTH = 8
const MAX_SCRUB_DEPTH = 24

/**
 * @param {unknown} value
 * @returns {value is string | String}
 */
function isStringLike(value) {
  return typeof value === 'string' || value instanceof String
}

/**
 * Collect runtime secret values from Worker `env` bindings so Sentry hooks can
 * redact accidental appearances in breadcrumbs, tags, extras, spans, or logs.
 *
 * @param {Record<string, unknown> | undefined} env
 * @returns {string[]}
 */
function collectSensitiveEnvValues(env) {
  if (!env || typeof env !== 'object') return []
  const secrets = new Set()
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string' || PUBLIC_ENV_KEY_PREFIX.test(key) || !SENSITIVE_ENV_KEY_PATTERN.test(key)) continue
    const trimmed = value.trim()
    if (trimmed.length >= MIN_ENV_SECRET_LENGTH) secrets.add(trimmed)
    if (/(?:^|_)DSN(?:$|_)/i.test(key)) {
      try {
        const parsed = new URL(trimmed)
        if (parsed.username && parsed.username.length >= MIN_ENV_SECRET_LENGTH) secrets.add(parsed.username)
        if (parsed.password && parsed.password.length >= MIN_ENV_SECRET_LENGTH) secrets.add(parsed.password)
      } catch {
        // Non-URL DSN values are already covered verbatim above.
      }
    }
  }
  return [...secrets].sort((a, b) => b.length - a.length)
}

/**
 * @param {string} value
 * @param {string[]} envSecrets
 * @returns {string}
 */
function scrubSensitiveText(value, envSecrets = []) {
  let out = value
  for (const secret of envSecrets) {
    if (secret && out.includes(secret)) {
      out = out.split(secret).join('[Filtered]')
    }
  }
  out = out.replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, '$1 [Filtered]')
  out = out.replace(/\bsk-ant-[A-Za-z0-9_-]{8,}\b/g, '[Filtered]')
  out = out.replace(/\bsk-(?:proj-|or-)?[A-Za-z0-9_-]{16,}\b/g, '[Filtered]')
  out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[Filtered]')
  out = out.replace(
    /\b(authorization|proxy-authorization|ocp-apim-subscription-key|x-api-key|x-goog-api-key|set-cookie|cookie)\s*([:=])\s*[^\r\n,;"]+/gi,
    '$1$2[Filtered]'
  )
  return out
}

/**
 * Strip query strings, fragments, URL credentials, Cloudflare account IDs, and
 * any runtime secret from a URL string.
 *
 * @param {string} rawUrl
 * @param {string[]} envSecrets
 * @returns {string}
 */
function sanitizeUrlString(rawUrl, envSecrets = []) {
  let out = rawUrl
  const cut = out.search(/[?#]/)
  if (cut !== -1) out = out.slice(0, cut)
  out = out.replace(/^(https?:\/\/)[^/\s]+@/i, '$1')
  out = out.replace(/(\/accounts\/)[^/\s?#]+(?=\/|$)/gi, '$1[Filtered]')
  return scrubSensitiveText(out, envSecrets)
}

/**
 * @param {string} value
 * @param {string[]} envSecrets
 * @returns {string}
 */
function sanitizeTextAndUrls(value, envSecrets = []) {
  const withCleanUrls = value.replace(/https?:\/\/[^\s"'<>]+/gi, url => sanitizeUrlString(url, envSecrets))
  return scrubSensitiveText(withCleanUrls, envSecrets)
}

/**
 * Recursively drop sensitive keys and scrub string values in place.
 *
 * @param {unknown} target
 * @param {string[]} envSecrets
 * @param {number} [depth]
 * @param {WeakSet<object>} [seen]
 * @param {Set<string>} [skipKeys]
 */
function scrubStructure(target, envSecrets = [], depth = 0, seen = new WeakSet(), skipKeys = null) {
  if (!target || typeof target !== 'object') return
  if (seen.has(target)) return
  seen.add(target)

  if (Array.isArray(target)) {
    for (let i = 0; i < target.length; i++) {
      const item = target[i]
      if (isStringLike(item)) {
        target[i] = sanitizeTextAndUrls(String(item), envSecrets)
      } else if (item && typeof item === 'object') {
        if (depth >= MAX_SCRUB_DEPTH) {
          target[i] = '[Filtered]'
        } else {
          scrubStructure(item, envSecrets, depth + 1, seen)
        }
      }
    }
    return
  }

  for (const key of Object.keys(target)) {
    if (skipKeys && skipKeys.has(key)) continue
    if (SENSITIVE_FIELD_KEY_PATTERN.test(key)) {
      delete target[key]
      continue
    }
    const value = target[key]
    if (isStringLike(value)) {
      target[key] = sanitizeTextAndUrls(String(value), envSecrets)
    } else if (value && typeof value === 'object') {
      if (depth >= MAX_SCRUB_DEPTH) {
        target[key] = '[Filtered]'
      } else {
        scrubStructure(value, envSecrets, depth + 1, seen)
      }
    }
  }
}

/**
 * @param {unknown} value
 * @returns {string | undefined}
 */
function normalizeSafeCorrelationId(value) {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim()
  return isValidCorrelationId(normalized) ? normalized : undefined
}

/**
 * @param {Record<string, unknown> | undefined} values
 * @param {Set<string>} protectedKeys
 */
function scrubCorrelationValues(values, protectedKeys) {
  if (!values) return

  for (const key of Object.keys(values)) {
    if (!protectedKeys.has(key.toLowerCase())) continue
    const normalized = normalizeSafeCorrelationId(values[key])
    if (normalized === undefined) {
      delete values[key]
    } else {
      values[key] = normalized
    }
  }
}

/**
 * Drop raw console breadcrumbs (which can carry arbitrary debug strings) and
 * strip query strings, fragments, headers, account IDs, and runtime secrets
 * from all remaining breadcrumbs.
 *
 * @template {Record<string, unknown>} T
 * @param {T | null | undefined} breadcrumb
 * @param {string[]} [envSecrets]
 * @returns {T | null}
 */
function scrubSentryBreadcrumb(breadcrumb, envSecrets = []) {
  if (!breadcrumb || typeof breadcrumb !== 'object') return breadcrumb ?? null
  if (breadcrumb.category === 'console') return null
  if (typeof breadcrumb.message === 'string') {
    breadcrumb.message = sanitizeTextAndUrls(breadcrumb.message, envSecrets)
  }
  if (breadcrumb.data && typeof breadcrumb.data === 'object') {
    for (const key of Object.keys(breadcrumb.data)) {
      const lower = key.toLowerCase()
      if (BREADCRUMB_DROPPED_DATA_KEYS.has(lower) || SENSITIVE_FIELD_KEY_PATTERN.test(key)) {
        delete breadcrumb.data[key]
      } else if (BREADCRUMB_URL_DATA_KEYS.has(lower) && typeof breadcrumb.data[key] === 'string') {
        breadcrumb.data[key] = sanitizeUrlString(breadcrumb.data[key], envSecrets)
      }
    }
    scrubStructure(breadcrumb.data, envSecrets)
  }
  return breadcrumb
}

/**
 * @template {Record<string, unknown>} T
 * @param {T | null | undefined} breadcrumb
 * @param {Record<string, unknown>} [env]
 * @returns {T | null}
 */
export function applySentryBreadcrumbFilter(breadcrumb, env) {
  return scrubSentryBreadcrumb(breadcrumb, collectSensitiveEnvValues(env))
}

/**
 * @template {Record<string, unknown>} T
 * @param {T} span
 * @param {string[]} [envSecrets]
 * @returns {T}
 */
function scrubSentrySpan(span, envSecrets = []) {
  if (!span || typeof span !== 'object') return span
  scrubCorrelationValues(span.data, CORRELATION_SPAN_ATTRIBUTES)
  applySentrySpanHeaderAllowlist(span.data, envSecrets)
  if (typeof span.description === 'string') {
    span.description = sanitizeTextAndUrls(span.description, envSecrets)
  }
  return span
}

/**
 * @template {Record<string, unknown>} T
 * @param {T} event
 * @param {string[]} [envSecrets]
 * @returns {T}
 */
function scrubSentryEvent(event, envSecrets = []) {
  if (!event || typeof event !== 'object') return event
  // Malformed caller-controlled ids never reach Sentry verbatim.
  scrubCorrelationValues(event.request?.headers, CORRELATION_HEADER_NAMES)
  applySentryRequestAllowlist(event.request, envSecrets)
  applySentrySpanHeaderAllowlist(event.contexts?.trace?.data, envSecrets)
  for (const span of Array.isArray(event.spans) ? event.spans : []) {
    scrubSentrySpan(span, envSecrets)
  }
  if (Array.isArray(event.breadcrumbs)) {
    event.breadcrumbs = event.breadcrumbs
      .map(crumb => scrubSentryBreadcrumb(crumb, envSecrets))
      .filter(Boolean)
  } else if (event.breadcrumbs && Array.isArray(event.breadcrumbs.values)) {
    event.breadcrumbs.values = event.breadcrumbs.values
      .map(crumb => scrubSentryBreadcrumb(crumb, envSecrets))
      .filter(Boolean)
  }
  if (typeof event.transaction === 'string') {
    event.transaction = sanitizeTextAndUrls(event.transaction, envSecrets)
  }
  if (typeof event.message === 'string') {
    event.message = sanitizeTextAndUrls(event.message, envSecrets)
  }
  if (event.logentry && typeof event.logentry === 'object') {
    scrubStructure(event.logentry, envSecrets)
  }
  if (event.exception && Array.isArray(event.exception.values)) {
    for (const ex of event.exception.values) {
      if (ex && typeof ex.value === 'string') {
        ex.value = sanitizeTextAndUrls(ex.value, envSecrets)
      }
    }
  }
  if (event.tags && typeof event.tags === 'object') {
    scrubStructure(event.tags, envSecrets)
  }
  if (event.extra && typeof event.extra === 'object') {
    scrubStructure(event.extra, envSecrets)
  }
  if (event.contexts && typeof event.contexts === 'object') {
    scrubStructure(event.contexts, envSecrets, 0, new WeakSet(), new Set(['trace']))
  }
  if (event.user && typeof event.user === 'object') {
    delete event.user.ip_address
    scrubStructure(event.user, envSecrets)
  }
  return event
}

/**
 * @template {Record<string, unknown>} T
 * @param {T} log
 * @param {string[]} [envSecrets]
 * @returns {T}
 */
function scrubSentryLog(log, envSecrets = []) {
  if (!log || typeof log !== 'object') return log
  // @sentry/core 10.44+ passes the log text on `log.message` (which may be a
  // boxed `String` object for parameterized `Sentry.logger.fmt` templates) and
  // only maps it to `body` after `beforeSendLog` returns. Scrub both.
  if (isStringLike(log.message)) {
    log.message = sanitizeTextAndUrls(String(log.message), envSecrets)
  }
  if (isStringLike(log.body)) {
    log.body = sanitizeTextAndUrls(String(log.body), envSecrets)
  }
  if (log.attributes && typeof log.attributes === 'object') {
    scrubStructure(log.attributes, envSecrets)
  }
  return log
}

/**
 * @template {Record<string, unknown>} T
 * @param {T} log
 * @param {Record<string, unknown>} [env]
 * @returns {T}
 */
export function applySentryLogFilter(log, env) {
  return scrubSentryLog(log, collectSensitiveEnvValues(env))
}

/**
 * @template {Record<string, unknown>} T
 * @param {T} event
 * @param {Record<string, unknown>} [env]
 * @returns {T}
 */
export function applySentryCorrelationRequestFilter(event, env) {
  return scrubSentryEvent(event, collectSensitiveEnvValues(env))
}

/**
 * @template {Record<string, unknown>} T
 * @param {T} span
 * @param {Record<string, unknown>} [env]
 * @returns {T}
 */
export function applySentryCorrelationSpanFilter(span, env) {
  return scrubSentrySpan(span, collectSensitiveEnvValues(env))
}

/**
 * @param {Record<string, unknown> | undefined} request
 * @param {string[]} [envSecrets]
 */
function applySentryRequestAllowlist(request, envSecrets = []) {
  if (!request || typeof request !== 'object') return
  const headers = request.headers
  if (headers && typeof headers === 'object') {
    for (const key of Object.keys(headers)) {
      if (!SAFE_REQUEST_HEADER_NAMES.has(key.toLowerCase())) {
        delete headers[key]
      } else if (typeof headers[key] === 'string') {
        headers[key] = scrubSensitiveText(headers[key], envSecrets)
      }
    }
  }
  delete request.cookies
  delete request.data
  delete request.env
  // Query values are caller-controlled; FX routes record their parsed params
  // in their own Sentry context instead.
  delete request.query_string
  if (typeof request.url === 'string') {
    request.url = sanitizeUrlString(request.url, envSecrets)
  }
}

/**
 * @param {Record<string, unknown> | undefined} data
 * @param {string[]} [envSecrets]
 */
function applySentrySpanHeaderAllowlist(data, envSecrets = []) {
  if (!data || typeof data !== 'object') return
  for (const key of Object.keys(data)) {
    const lower = key.toLowerCase()
    if (lower.startsWith(SPAN_REQUEST_HEADER_PREFIX)) {
      if (!SAFE_SPAN_HEADER_ATTRIBUTE_NAMES.has(lower)) {
        delete data[key]
      } else if (typeof data[key] === 'string') {
        data[key] = scrubSensitiveText(data[key], envSecrets)
      }
    } else if (lower.startsWith(SPAN_RESPONSE_HEADER_PREFIX)) {
      delete data[key]
    } else if (lower === 'url.query' || lower === 'http.query' || lower === 'url.fragment' || lower === 'http.fragment') {
      delete data[key]
    } else if ((lower === 'url.full' || lower === 'http.url') && typeof data[key] === 'string') {
      data[key] = sanitizeUrlString(data[key], envSecrets)
    } else if (SENSITIVE_FIELD_KEY_PATTERN.test(key)) {
      delete data[key]
    } else if (typeof data[key] === 'string') {
      data[key] = sanitizeTextAndUrls(data[key], envSecrets)
    }
  }
}

/**
 * @param {{ SENTRY_DSN?: string }} env
 * @returns {boolean}
 */
function isFxMonitoringEnabled(env) {
  return typeof env?.SENTRY_DSN === 'string' && env.SENTRY_DSN.trim().length > 0
}

/**
 * @param {{ SENTRY_TRACES_RATE?: string } | undefined} env
 * @returns {number}
 */
function resolveTracesSampleRate(env) {
  const raw = env?.SENTRY_TRACES_RATE
  if (raw === undefined || raw === null) {
    return DEFAULT_TRACES_SAMPLE_RATE
  }
  if (typeof raw === 'string' && raw.trim() === '') {
    return DEFAULT_TRACES_SAMPLE_RATE
  }
  const parsed = Number(raw)
  // Clamp to a valid sample rate; a garbage or out-of-range knob (e.g. "5")
  // falls back to the default rather than sampling every request.
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
    return DEFAULT_TRACES_SAMPLE_RATE
  }
  return parsed
}

// Only attach sentry-trace/baggage headers on outbound calls to resplit-owned
// hosts. Without this, tracing propagates the headers to every fetch — including
// third-party upstream endpoints — leaking trace ids. Inbound trace
// continuation (iOS/web → worker) is unaffected; this governs OUTBOUND only.
const TRACE_PROPAGATION_TARGETS = [
  // Anchored to scheme + authority so third-party paths/queries containing
  // `//resplit.app` or lookalike hosts (`resplit.app.evil.com`) never match.
  /^https?:\/\/([a-z0-9-]+\.)*resplit\.app(?::\d+)?(?:\/|\?|#|$)/i,
]

/**
 * @param {{ SENTRY_DSN?: string, SENTRY_ENVIRONMENT?: string, SENTRY_RELEASE?: string, SENTRY_TRACES_RATE?: string }} env
 * @returns {import('@sentry/cloudflare').CloudflareOptions | undefined}
 */
export function getSentryWorkerOptions(env) {
  if (!isFxMonitoringEnabled(env)) {
    return undefined
  }

  const runtime = getRuntimeMetadata(env)
  const envSecrets = collectSensitiveEnvValues(env)
  return {
    dsn: env.SENTRY_DSN,
    enabled: true,
    environment: runtime.environment,
    release: runtime.release || undefined,
    tracesSampleRate: resolveTracesSampleRate(env),
    tracePropagationTargets: TRACE_PROPAGATION_TARGETS,
    sendDefaultPii: false,
    enableLogs: true,
    transportOptions: { fetch: createCheckInTrackingFetch(), recordDroppedEvent },
    beforeBreadcrumb: breadcrumb => scrubSentryBreadcrumb(breadcrumb, envSecrets),
    beforeSend: event => scrubSentryEvent(event, envSecrets),
    beforeSendSpan: span => scrubSentrySpan(span, envSecrets),
    beforeSendTransaction: event => scrubSentryEvent(event, envSecrets),
    beforeSendLog: log => scrubSentryLog(log, envSecrets),
    initialScope: {
      tags: {
        surface: SURFACE,
        runtime: 'worker',
      },
    },
  }
}

function recordDroppedEvent(reason, category, count) {
  if (reason === 'ratelimit_backoff' && category === 'monitor') rateLimitedMonitorDrops++
  sentrySdk.getClient?.()?.recordDroppedEvent?.(reason, category, count)
}

export function createCheckInTrackingFetch() {
  return async (url, init) => {
    const checkInIds = typeof init?.body === 'string'
      ? Array.from(init.body.matchAll(/"check_in_id":"([0-9a-f]{32})"/g), match => match[1])
      : []
    // Both phases share an id and can finish out of order during the same flush.
    const terminalCheckInIds = checkInIds.length === 0 ? [] : init.body.split('\n').flatMap(line => {
      try {
        const item = JSON.parse(line)
        return (item?.status === 'ok' || item?.status === 'error') && checkInIds.includes(item.check_in_id)
          ? [item.check_in_id] : []
      } catch {
        return []
      }
    })
    let resolveDelivery
    const inFlight = terminalCheckInIds.length === 0 ? undefined
      : new Promise(resolve => { resolveDelivery = resolve })
    for (const checkInId of terminalCheckInIds) {
      terminalCheckInInFlight.set(checkInId, inFlight)
      for (const observe of terminalCheckInObservers) observe(checkInId)
    }
    try {
      const response = await globalThis.fetch(url, init)
      resolveDelivery?.({ statusCode: response.status })
      return response
    } catch (error) {
      resolveDelivery?.({ error: asError(error).message })
      throw error
    } finally {
      for (const checkInId of terminalCheckInIds) {
        if (terminalCheckInInFlight.get(checkInId) === inFlight) terminalCheckInInFlight.delete(checkInId)
      }
    }
  }
}

export function setCheckInDeliveryForTests(checkInId, delivery) {
  terminalCheckInInFlight.set(checkInId, Promise.resolve(delivery))
}

export function setSentryWorkerSdkForTests(mock) {
  sentrySdk = mock
}

export function resetSentryWorkerSdkForTests() {
  sentrySdk = Sentry
}

/**
 * @param {{ SENTRY_RELEASE?: string, CF_VERSION_METADATA?: { id?: string } } | undefined} env
 * @returns {string | null}
 */
export function resolveWorkerRelease(env) {
  const explicit = typeof env?.SENTRY_RELEASE === 'string' ? env.SENTRY_RELEASE.trim() : ''
  if (explicit) return explicit
  const cfVersionId = typeof env?.CF_VERSION_METADATA?.id === 'string' ? env.CF_VERSION_METADATA.id.trim() : ''
  return cfVersionId || null
}

/**
 * @param {{ SENTRY_DSN?: string, SENTRY_ENVIRONMENT?: string, SENTRY_RELEASE?: string, CF_VERSION_METADATA?: { id?: string } }} env
 * @returns {{ surface: string, runtime: string, environment: string, release: string | null }}
 */
function getRuntimeMetadata(env) {
  const environment = typeof env?.SENTRY_ENVIRONMENT === 'string' ? env.SENTRY_ENVIRONMENT.trim() : ''
  return {
    surface: SURFACE,
    runtime: 'worker',
    environment: environment || 'production',
    release: resolveWorkerRelease(env),
  }
}

/**
 * @param {'log' | 'info' | 'warn' | 'error'} level
 * @param {Record<string, unknown>} event
 * @param {{ SENTRY_DSN?: string, SENTRY_ENVIRONMENT?: string, SENTRY_RELEASE?: string }} env
 */
export function logFxMonitoringEvent(level, event, env) {
  try {
    event = safeFxRequestFields(event)
    const runtime = getRuntimeMetadata(env)
    const payload = JSON.stringify({
      timestamp: new Date().toISOString(),
      surface: runtime.surface,
      runtime: runtime.runtime,
      environment: runtime.environment,
      release: runtime.release,
      domain: 'fx',
      ...event,
    })
    const line = `[FX_MONITORING] ${payload}`

    switch (level) {
    case 'log':
    case 'info':
      console.log(line)
      break
    case 'warn':
      console.warn(line)
      break
    case 'error':
      console.error(line)
      break
    }
    emitSentryLog(level, typeof event.signal === 'string' ? event.signal : 'fx_monitoring', event)
  } catch (error) {
    writeFxMonitoringFailure(error)
  }
}

// These fields can originate in URL query strings. Reject them rather than
// sending arbitrary text to either console or the Sentry Logs sink.
function safeFxRequestFields(event) {
  const safe = { ...event }
  for (const key of ['from', 'to']) {
    if (safe[key] != null && !/^[A-Z]{3}$/.test(safe[key])) delete safe[key]
  }
  for (const key of ['requestedDate', 'resolvedDate', 'start', 'end', 'anchorDate']) {
    if (safe[key] != null && !/^\d{4}-\d{2}-\d{2}$/.test(safe[key])) delete safe[key]
  }
  return safe
}

function sentryLogAttributes(event) {
  const attributes = {}
  for (const [key, value] of Object.entries(event || {})) {
    if (value === null || value === undefined) continue
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      attributes[key] = value
    } else {
      attributes[key] = JSON.stringify(value)
    }
  }
  return attributes
}

/**
 * Sentry Logs (`enableLogs`) only fire when the SDK logger is actually called.
 * Missing logger is a no-op so a paid FX path never dies on telemetry.
 *
 * @param {'log' | 'info' | 'warn' | 'error'} level
 * @param {string} message
 * @param {Record<string, unknown>} event
 * @returns {boolean} true when a logger method ran
 */
export function emitSentryLog(level, message, event) {
  const logger = sentrySdk && sentrySdk.logger
  const method = level === 'warn' ? 'warn' : level === 'error' ? 'error' : 'info'
  if (!logger || typeof logger[method] !== 'function') return false
  logger[method](message, sentryLogAttributes(event))
  return true
}

/**
 * @param {unknown} error
 */
function writeFxMonitoringFailure(error) {
  try {
    console.error(`[FX_MONITORING] ${JSON.stringify({
      timestamp: new Date().toISOString(),
      domain: 'fx',
      signal: 'monitoring_log_failed',
      error_class: 'MonitoringError',
      error_code: 'MONITORING_LOG_FAILED',
    })}`)
  } catch {
    return
  }
}

/**
 * @param {string} signal
 * @param {{ SENTRY_DSN?: string, SENTRY_ENVIRONMENT?: string, SENTRY_RELEASE?: string }} env
 * @returns {Promise<boolean>}
 */
async function flushSentryBestEffort(signal, env) {
  try {
    const flushed = await sentrySdk.flush(SENTRY_FLUSH_TIMEOUT_MS)
    if (!flushed) {
      logFxMonitoringEvent('error', {
        signal: 'sentry_flush_failed',
        originalSignal: signal,
        flushTimeoutMs: SENTRY_FLUSH_TIMEOUT_MS,
      }, env)
    }
    return flushed
  } catch (error) {
    logFxMonitoringEvent('error', {
      signal: 'sentry_flush_failed',
      originalSignal: signal,
      flushTimeoutMs: SENTRY_FLUSH_TIMEOUT_MS,
      error_class: 'MonitoringError',
      error_code: 'SENTRY_FLUSH_FAILED',
    }, env)
    return false
  }
}

/**
 * @param {string} signal
 * @param {{ SENTRY_DSN?: string, SENTRY_ENVIRONMENT?: string, SENTRY_RELEASE?: string }} env
 * @param {() => void} capture
 * @returns {Promise<boolean>}
 */
async function captureWithSentryBestEffort(signal, env, capture) {
  try {
    capture()
  } catch (error) {
    logFxMonitoringEvent('error', {
      signal: 'sentry_capture_failed',
      originalSignal: signal,
      error_class: 'MonitoringError',
      error_code: 'SENTRY_CAPTURE_FAILED',
    }, env)
    return false
  }

  return flushSentryBestEffort(signal, env)
}

/**
 * @param {unknown} error
 * @param {{
 *   route: string
 *   signal: string
 *   source?: 'fx-coverage-route' | 'fx-canary-cron'
 *   requestId?: string
 *   from?: string
 *   to?: string
 *   requestedDate?: string
 *   start?: string
 *   end?: string
 *   anchorDate?: string
 *   requestedDays?: number
 * }} context
 * @param {{ SENTRY_DSN?: string, SENTRY_ENVIRONMENT?: string, SENTRY_RELEASE?: string }} env
 * @returns {Promise<boolean>}
 */
export async function captureFxRouteFailure(error, context, env) {
  // Never inspect/coerce the thrown value (including name, stack, cause and
  // toString). It may contain upstream/provider payloads. Build a fresh fixed
  // exception and a closed context before touching any observability sink.
  const normalizedError = new Error('FX route exception')
  normalizedError.name = 'FxRouteException'
  const safeContext = {
    route: ['quote', 'history', 'coverage', 'cron_fx_canary'].includes(context.route) ? context.route : 'unknown',
    signal: context.route === 'cron_fx_canary' ? 'canary_error' : 'worker_route_exception',
    requestId: normalizeSafeCorrelationId(context.requestId),
    error_class: normalizedError.name,
    error_code: 'FX_ROUTE_FAILED',
  }
  logFxMonitoringEvent('error', {
    ...safeContext,
  }, env)

  if (!isFxMonitoringEnabled(env)) {
    return false
  }

  return captureWithSentryBestEffort(safeContext.signal, env, () => {
    sentrySdk.withScope(scope => {
      scope.setLevel('error')
      scope.setTag('surface', SURFACE)
      scope.setTag('runtime', 'worker')
      scope.setTag('route', safeContext.route)
      scope.setTag('monitoring.domain', 'fx')
      scope.setTag('monitoring.signal', safeContext.signal)
      if (safeContext.requestId) {
        scope.setTag('request.id', safeContext.requestId)
      }
      scope.setTag('error.code', safeContext.error_code)
      scope.setContext('fxRoute', safeContext)
      sentrySdk.captureException(normalizedError)
    })
  })
}

/**
 * @param {Awaited<import('./fx-diagnostics.mjs').buildFxCoverageReport>} report
 * @param {'fx-coverage-route'} source
 * @param {string | undefined} requestId
 * @param {{ SENTRY_DSN?: string, SENTRY_ENVIRONMENT?: string, SENTRY_RELEASE?: string }} env
 * @returns {Promise<boolean>}
 */
export async function captureFxCoverageMismatch(report, source, requestId, env) {
  if (report.signals.length === 0) {
    logFxMonitoringEvent('warn', {
      signal: 'fx_integrity_warning',
      source,
      from: report.from,
      to: report.to,
      anchorDate: report.anchorDate,
      requestedDays: report.requestedDays,
      mismatchCount: report.mismatchCount,
      requestId,
    }, env)
  } else {
    for (const signal of report.signals) {
      logFxMonitoringEvent('warn', {
        signal,
        source,
        from: report.from,
        to: report.to,
        anchorDate: report.anchorDate,
        requestedDays: report.requestedDays,
        quoteResolution: report.quote.resolutionKind,
        quoteResolvedDate: report.quote.resolvedDate,
        historyCoverage: report.historyCoverage,
        requestId,
      }, env)
    }
  }

  // Public coverage mismatches stay log-only. Cron canary failures escalate via captureFxCanaryIncident.
  return false
}

/**
 * @param {unknown} error
 * @param {{
 *   source: 'fx-coverage-route' | 'fx-canary-cron'
 *   from: string
 *   to: string
 *   anchorDate: string
 *   requestedDays: number
 *   requestId?: string
 * }} context
 * @param {{ SENTRY_DSN?: string, SENTRY_ENVIRONMENT?: string, SENTRY_RELEASE?: string }} env
 * @returns {Promise<boolean>}
 */
export async function captureFxCoverageFailure(error, context, env) {
  const normalizedError = new Error('FX coverage failed')
  normalizedError.name = 'FxCoverageException'
  context = safeFxRequestFields(context)
  logFxMonitoringEvent('error', {
    signal: 'coverage_failure',
    source: context.source,
    from: context.from,
    to: context.to,
    anchorDate: context.anchorDate,
    requestedDays: context.requestedDays,
    requestId: context.requestId,
    error_class: normalizedError.name,
    error_code: 'FX_COVERAGE_FAILED',
  }, env)

  if (!isFxMonitoringEnabled(env)) {
    return false
  }

  return captureWithSentryBestEffort('coverage_failure', env, () => {
    sentrySdk.withScope(scope => {
      scope.setLevel('error')
      scope.setTag('surface', SURFACE)
      scope.setTag('runtime', 'worker')
      scope.setTag('monitoring.domain', 'fx')
      scope.setTag('monitoring.signal', 'coverage_failure')
      scope.setTag('fx.source', context.source)
      scope.setTag('fx.from', context.from)
      scope.setTag('fx.to', context.to)
      if (context.requestId) {
        scope.setTag('request.id', context.requestId)
      }
      scope.setContext('fxCoverageRequest', {
        anchorDate: context.anchorDate,
        requestedDays: context.requestedDays,
        requestId: context.requestId,
      })
      sentrySdk.captureException(normalizedError)
    })
  })
}

/**
 * @param {{
 *   checkedAt: string
 *   mismatchCount: number
 *   failureCount: number
 *   results: Array<{
 *     pair: { from: string, to: string }
 *     anchorDate: string
 *     ok: boolean
 *     report?: { mismatchCount: number }
 *     summary?: string
 *     error?: string
 *   }>
 * }} report
 * @param {string | undefined} requestId
 * @param {{ SENTRY_DSN?: string, SENTRY_ENVIRONMENT?: string, SENTRY_RELEASE?: string }} env
 * @returns {Promise<boolean>}
 */
export async function captureFxCanaryIncident(report, requestId, env) {
  const failingResults = report.results.filter(result => !result.ok)
  // Sentry normalizes context depth to 3, so nested objects render as "[Object]".
  // Keep each check as one flat line so the Sentry UI shows pair, date, and cause.
  const failingChecks = failingResults.map(describeFailingCanaryCheck)
  const failingPairs = [...new Set(failingResults.map(result => `${result.pair.from}->${result.pair.to}`))]
    .join(',')
    .slice(0, SENTRY_TAG_VALUE_MAX_LENGTH)

  if (!isFxMonitoringEnabled(env)) {
    return false
  }

  return captureWithSentryBestEffort('canary_error', env, () => {
    sentrySdk.withScope(scope => {
      scope.setLevel('error')
      scope.setTag('surface', SURFACE)
      scope.setTag('runtime', 'worker')
      scope.setTag('monitoring.domain', 'fx')
      scope.setTag('monitoring.signal', 'canary_error')
      scope.setTag('fx.source', 'fx-canary-cron')
      if (requestId) {
        scope.setTag('request.id', requestId)
      }
      if (failingPairs) {
        scope.setTag('fx.failingPairs', failingPairs)
      }
      scope.setContext('fxCanary', {
        checkedAt: report.checkedAt,
        mismatchCount: report.mismatchCount,
        quoteMismatchCount: report.quoteMismatchCount ?? null,
        failureCount: report.failureCount,
        adjustedHistoricalAnchors: report.adjustedHistoricalAnchors ?? [],
        failingChecks,
        requestId,
      })
      sentrySdk.captureMessage(
        `FX canary failed with ${report.mismatchCount} mismatches and ${report.failureCount} failures`
      )
    })
  })
}

/**
 * @param {{
 *   pair: { from: string, to: string }
 *   anchorDate: string
 *   report?: { mismatchCount?: number }
 *   summary?: string
 *   error?: string
 * }} result
 * @returns {string}
 */
function describeFailingCanaryCheck(result) {
  const details = []
  const mismatchCount = result.report?.mismatchCount
  if (typeof mismatchCount === 'number') {
    details.push(`${mismatchCount} mismatches`)
  }
  if (result.summary) {
    details.push(result.summary)
  }
  if (result.error) {
    details.push(`error=${result.error}`)
  }
  return `${result.pair.from}->${result.pair.to}@${result.anchorDate}: ${details.join('; ')}`
    .replace(/\s*\r?\n\s*/g, ' ')
}

/**
 * @param {{ SENTRY_DSN?: string, SENTRY_ENVIRONMENT?: string, SENTRY_RELEASE?: string }} env
 * @returns {string | null}
 */
function startCanaryCheckIn(env, monitorSlug, config) {
  if (!isFxMonitoringEnabled(env)) {
    return null
  }

  try {
    return sentrySdk.captureCheckIn(
      {
        monitorSlug,
        status: 'in_progress',
      },
      config
    )
  } catch (error) {
    logFxMonitoringEvent('error', {
      signal: 'sentry_capture_failed',
      originalSignal: 'canary_checkin',
      phase: 'start',
      error: asError(error).message,
    }, env)
    return null
  }
}

/**
 * @param {string | null} checkInId
 * @param {'ok' | 'error'} status
 * @param {number} startedAt
 * @param {{ SENTRY_DSN?: string, SENTRY_ENVIRONMENT?: string, SENTRY_RELEASE?: string }} env
 * @returns {Promise<boolean>}
 */
async function finishCanaryCheckIn(checkInId, status, startedAt, env, monitorSlug) {
  if (!checkInId || !isFxMonitoringEnabled(env)) {
    return false
  }

  let previousDelivery
  for (let attempt = 1; attempt <= 2; attempt++) {
    let inFlight
    // Cloudflare flush may defer starting fetch until after capture returns.
    const takeInFlight = registeredId => {
      if (registeredId !== checkInId || inFlight) return
      inFlight = terminalCheckInInFlight.get(checkInId)
      if (inFlight) {
        terminalCheckInInFlight.delete(checkInId)
        terminalCheckInObservers.delete(takeInFlight)
      }
    }
    terminalCheckInObservers.add(takeInFlight)
    const attemptStartedAt = Date.now()
    const dropsBefore = rateLimitedMonitorDrops
    try {
      const capturing = captureWithSentryBestEffort('canary_checkin', env, () => {
        sentrySdk.captureCheckIn({
          checkInId,
          monitorSlug,
          status,
          duration: Number(((Date.now() - startedAt) / 1000).toFixed(3)),
        })
      })
      takeInFlight(checkInId)
      await capturing
    } finally {
      terminalCheckInObservers.delete(takeInFlight)
    }
    const dropsAfter = rateLimitedMonitorDrops
    let delivery, timedOut = false
    if (inFlight) {
      let timer
      try {
        delivery = await Promise.race([
          inFlight,
          new Promise(resolve => {
            timer = setTimeout(() => {
              timedOut = true
              resolve(undefined)
            }, Math.max(0, 2 * SENTRY_FLUSH_TIMEOUT_MS - (Date.now() - attemptStartedAt)))
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    const previous = previousDelivery ? {
      previousStatusCode: previousDelivery.statusCode,
      previousError: previousDelivery.error,
    } : {}
    if (delivery?.statusCode >= 200 && delivery.statusCode <= 299) {
      logFxMonitoringEvent('log', {
        signal: 'canary_checkin_delivered',
        monitorSlug,
        status,
        statusCode: delivery.statusCode,
        attempt,
        ...previous,
      }, env)
      return true
    }

    const reason = !inFlight ? (dropsAfter > dropsBefore ? 'rate_limited' : 'not_sent')
      : timedOut ? 'pending'
        : delivery.error !== undefined ? 'network_error'
          : delivery.statusCode === 429 ? 'rate_limited' : 'rejected'
    const retrying = attempt === 1 && ['not_sent', 'network_error', 'rejected'].includes(reason)
    logFxMonitoringEvent(retrying ? 'warn' : 'error', {
      signal: retrying ? 'canary_checkin_undelivered' : 'canary_checkin_unconfirmed',
      monitorSlug,
      status,
      attempt,
      reason,
      statusCode: delivery?.statusCode,
      error: delivery?.error,
      ...previous,
    }, env)
    if (!retrying) return false
    previousDelivery = delivery
  }
  return false
}

export function startFxCanaryCheckIn(env) {
  return startCanaryCheckIn(env, FX_CANARY_MONITOR_SLUG, FX_CANARY_MONITOR_CONFIG)
}

export function finishFxCanaryCheckIn(checkInId, status, startedAt, env) {
  return finishCanaryCheckIn(checkInId, status, startedAt, env, FX_CANARY_MONITOR_SLUG)
}

/**
 * @param {unknown} error
 * @returns {Error}
 */
function asError(error) {
  return error instanceof Error ? error : new Error(String(error))
}

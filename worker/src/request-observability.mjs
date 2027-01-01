import { attachRequestCorrelationHeaders, resolveRequestId } from './request-id.mjs'

// Keep telemetry beside the response, never in its body or public headers. Only
// closed route/leg vocabularies reach logs; URLs, request bodies and provider
// responses are deliberately unavailable to the completion logger.
const outcomes = new WeakMap()
const ROUTES = new Set([
  '/health', '/quote', '/history', '/coverage', '/cron/fx-canary',
])
const LEGS = new Set([
  'none', 'exact', 'prior_day_fallback', 'today_fallback', 'cache',
])

export function withFallbackLeg(response, leg) {
  if (!response || typeof response !== 'object') {
    return response
  }
  outcomes.set(response, LEGS.has(leg) ? leg : 'none')
  return response
}

export async function observeRequest(request, dispatch) {
  const startedAt = performance.now()
  const traceId = resolveRequestId(request)
  const headers = new Headers(request.headers)
  headers.set('x-resplit-trace-id', traceId)
  headers.set('x-request-id', traceId)
  const correlated = new Request(request, { headers })
  let path = 'unknown'
  try {
    path = new URL(request.url).pathname
  } catch {
    path = 'unknown'
  }
  let response
  try {
    response = await dispatch(correlated)
    const correlatedResponse = attachRequestCorrelationHeaders(response, traceId)
    if (correlatedResponse !== response && response && typeof response === 'object' && outcomes.has(response)) {
      outcomes.set(correlatedResponse, outcomes.get(response))
    }
    return correlatedResponse
  } finally {
    try {
      const fallbackLeg = response && typeof response === 'object'
        ? (outcomes.get(response) ?? 'none')
        : 'none'
      console.log(JSON.stringify({
        signal: 'request_completed',
        trace_id: traceId,
        route: ROUTES.has(path) ? path : 'unknown',
        status: response?.status ?? 500,
        duration_ms: Math.max(0, Math.round(performance.now() - startedAt)),
        fallback_leg: fallbackLeg,
      }))
    } catch {
      // Observability cannot replace the response, including on sink failure.
    }
  }
}

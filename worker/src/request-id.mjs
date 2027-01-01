export const REQUEST_ID_HEADER = 'x-request-id'
export const RESPLIT_TRACE_ID_HEADER = 'x-resplit-trace-id'
export const CORRELATION_EXPOSE_HEADERS = `${REQUEST_ID_HEADER}, ${RESPLIT_TRACE_ID_HEADER}, cf-ray`

const MAX_CORRELATION_ID_LENGTH = 96
const CORRELATION_ID_PATTERN = /^[A-Za-z0-9._:-]+$/

/**
 * @param {string} value
 * @returns {boolean}
 */
export function isValidCorrelationId(value) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= MAX_CORRELATION_ID_LENGTH &&
    CORRELATION_ID_PATTERN.test(value)
  )
}

/**
 * @param {Request} request
 * @returns {string}
 */
export function resolveRequestId(request) {
  return (
    validatedHeader(request, RESPLIT_TRACE_ID_HEADER) ??
    validatedHeader(request, REQUEST_ID_HEADER) ??
    crypto.randomUUID()
  )
}

/**
 * @param {string} requestId
 * @returns {Record<string, string>}
 */
export function requestCorrelationHeaders(requestId) {
  return {
    [REQUEST_ID_HEADER]: requestId,
    [RESPLIT_TRACE_ID_HEADER]: requestId,
    'Access-Control-Expose-Headers': CORRELATION_EXPOSE_HEADERS,
  }
}

/**
 * Merge required exposed header names into any existing Access-Control-Expose-Headers
 * value without duplicating entries or clobbering route-specific headers.
 *
 * @param {string | null} existing
 * @param {string} required
 * @returns {string}
 */
function mergeExposeHeaders(existing, required) {
  if (!existing || !existing.trim()) {
    return required
  }
  const seen = new Set()
  const merged = []
  for (const raw of `${existing}, ${required}`.split(',')) {
    const name = raw.trim()
    if (!name) continue
    const lower = name.toLowerCase()
    if (seen.has(lower)) continue
    seen.add(lower)
    merged.push(name)
  }
  return merged.join(', ')
}

/**
 * @param {Headers} headers
 * @param {string} requestId
 */
function applyCorrelationHeaders(headers, requestId) {
  headers.set(REQUEST_ID_HEADER, requestId)
  headers.set(RESPLIT_TRACE_ID_HEADER, requestId)
  headers.set(
    'Access-Control-Expose-Headers',
    mergeExposeHeaders(headers.get('Access-Control-Expose-Headers'), CORRELATION_EXPOSE_HEADERS)
  )
}

/**
 * @param {Response} response
 * @param {string} requestId
 * @returns {Response}
 */
export function attachRequestCorrelationHeaders(response, requestId) {
  try {
    applyCorrelationHeaders(response.headers, requestId)
    return response
  } catch (error) {
    if (!(error instanceof TypeError)) {
      throw error
    }
    const headers = new Headers(response.headers)
    applyCorrelationHeaders(headers, requestId)
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  }
}

/**
 * @param {Request} request
 * @param {string} header
 * @returns {string | undefined}
 */
function validatedHeader(request, header) {
  const value = request.headers.get(header)?.trim()
  if (
    !value ||
    !isValidCorrelationId(value)
  ) {
    return undefined
  }

  return value
}

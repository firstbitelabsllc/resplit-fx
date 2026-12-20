// Cloudflare Pages Direct Upload from a Worker. Same protocol and asset hash
// as `wrangler pages deploy` (wrangler 4.114 src/pages/upload.tsx and
// hash.ts): blake3(base64(bytes) + extension) truncated to 32 hex chars,
// a JWT from /upload-token, check-missing, upload, upsert-hashes, then one
// multipart deployment per branch carrying the {"/path": hash} manifest.
import { blake3 } from '@noble/hashes/blake3'
import { bytesToHex } from '@noble/hashes/utils'

export const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4'
// Upload request bodies stay well under wrangler's 40 MiB buckets so a batch's
// base64 body never dominates the 128 MB isolate.
export const MAX_BATCH_BYTES = 6 * 1024 * 1024
export const MAX_BATCH_FILES = 500
export const DEFAULT_PAGES_REQUEST_TIMEOUT_MS = 30_000

// mime@3 (wrangler's lookup) for the only extensions the package contains.
const CONTENT_TYPES = { json: 'application/json', js: 'application/javascript' }

const encoder = new TextEncoder()

export function encodeAsset(relativePath, text) {
  const extension = relativePath.includes('.') ? relativePath.slice(relativePath.lastIndexOf('.') + 1) : ''
  const contentType = CONTENT_TYPES[extension]
  if (!contentType) throw new Error(`Unsupported package file type: ${relativePath}`)
  const base64 = bytesToBase64(encoder.encode(text))
  const hash = bytesToHex(blake3(encoder.encode(base64 + extension))).slice(0, 32)
  return { hash, base64, contentType }
}

function bytesToBase64(bytes) {
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + chunk))
  }
  return btoa(binary)
}

export const PAGES_OPERATIONS = Object.freeze({
  UPLOAD_TOKEN: 'upload_token',
  CHECK_MISSING: 'check_missing',
  UPLOAD_ASSETS: 'upload_assets',
  UPSERT_HASHES: 'upsert_hashes',
  CREATE_DEPLOYMENT: 'create_deployment',
  LIST_DEPLOYMENTS: 'list_deployments'
})

export const PAGES_ERROR_REASONS = Object.freeze({
  NETWORK_ERROR: 'network_error',
  TIMEOUT: 'timeout',
  HTTP_ERROR: 'http_error',
  INVALID_RESPONSE: 'invalid_response',
  INVALID_DEPLOYMENT_ID: 'invalid_deployment_id'
})

const VALID_OPERATIONS = new Set(Object.values(PAGES_OPERATIONS))
const VALID_REASONS = new Set(Object.values(PAGES_ERROR_REASONS))
const DEPLOYMENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export function isValidDeploymentId(value) {
  return typeof value === 'string' && DEPLOYMENT_ID_PATTERN.test(value)
}

function sanitizeHttpStatus(status) {
  return Number.isInteger(status) && status >= 100 && status <= 599 ? status : null
}

function sanitizeProviderCode(code) {
  return Number.isInteger(code) && code >= 0 && code <= 99_999_999 ? code : null
}

// Sanitized boundary error: carries only closed safe enum operation/reason and
// bounded numeric status/code. Never includes account IDs, tokens, headers,
// transport exception text, or arbitrary provider error messages/bodies.
export class PagesApiError extends Error {
  constructor({ operation, reason, status = null, code = null }) {
    const safeOperation = VALID_OPERATIONS.has(operation) ? operation : 'unknown'
    const safeReason = VALID_REASONS.has(reason) ? reason : 'invalid_response'
    const safeStatus = sanitizeHttpStatus(status)
    const safeCode = sanitizeProviderCode(code)
    const parts = [safeReason]
    if (safeStatus !== null) parts.push(`status=${safeStatus}`)
    if (safeCode !== null) parts.push(`code=${safeCode}`)
    super(`Pages API ${safeOperation} failed (${parts.join(' ')})`)
    this.name = 'PagesApiError'
    this.operation = safeOperation
    this.reason = safeReason
    this.status = safeStatus
    this.code = safeCode
  }
}

export function createPagesClient({
  accountId,
  apiToken,
  projectName,
  fetchImpl = fetch,
  sleep = defaultSleep,
  requestTimeoutMs = DEFAULT_PAGES_REQUEST_TIMEOUT_MS
}) {
  if (!accountId || !apiToken || !projectName) {
    throw new Error('Pages publisher needs CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_PAGES_API_TOKEN and PAGES_PROJECT_NAME')
  }
  const effectiveTimeoutMs = Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
    ? requestTimeoutMs
    : DEFAULT_PAGES_REQUEST_TIMEOUT_MS
  const projectPath = `/accounts/${encodeURIComponent(accountId)}/pages/projects/${encodeURIComponent(projectName)}`
  let jwt = null

  async function call(operation, path, { method = 'GET', bearer, json, body, retryable = true } = {}) {
    const maxAttempts = retryable ? 3 : 1
    let lastError
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let response
      try {
        response = await fetchImpl(`${CLOUDFLARE_API_BASE}${path}`, {
          method,
          headers: {
            Authorization: `Bearer ${bearer}`,
            ...(json !== undefined ? { 'Content-Type': 'application/json' } : {})
          },
          body: json !== undefined ? JSON.stringify(json) : body,
          signal: AbortSignal.timeout(effectiveTimeoutMs)
        })
      } catch (error) {
        // Never copy raw transport/proxy exception text into logs, /run, or Sentry.
        const isTimeout = error?.name === 'TimeoutError' || error?.name === 'AbortError'
        lastError = new PagesApiError({
          operation,
          reason: isTimeout ? PAGES_ERROR_REASONS.TIMEOUT : PAGES_ERROR_REASONS.NETWORK_ERROR
        })
        if (attempt < maxAttempts) {
          await sleep(attempt * 1_000)
        }
        continue
      }
      let payload = null
      try {
        payload = await response.json()
      } catch {
        payload = null
      }
      if (response.ok && payload && typeof payload === 'object' && payload.success !== false) {
        return payload.result
      }
      const code = sanitizeProviderCode(payload?.errors?.[0]?.code)
      // Never copy arbitrary provider error messages or response bodies.
      lastError = new PagesApiError({
        operation,
        reason: response.ok ? PAGES_ERROR_REASONS.INVALID_RESPONSE : PAGES_ERROR_REASONS.HTTP_ERROR,
        status: response.status,
        code
      })
      if (response.status < 500 && response.status !== 429) throw lastError
      if (attempt < maxAttempts) {
        await sleep(attempt * 1_000)
      }
    }
    throw lastError
  }

  async function uploadJwt() {
    if (!jwt) {
      const result = await call(PAGES_OPERATIONS.UPLOAD_TOKEN, `${projectPath}/upload-token`, { bearer: apiToken })
      if (typeof result?.jwt !== 'string' || result.jwt.length === 0) {
        throw new PagesApiError({
          operation: PAGES_OPERATIONS.UPLOAD_TOKEN,
          reason: PAGES_ERROR_REASONS.INVALID_RESPONSE
        })
      }
      jwt = result.jwt
    }
    return jwt
  }

  return {
    async checkMissing(hashes) {
      const result = await call(PAGES_OPERATIONS.CHECK_MISSING, '/pages/assets/check-missing', {
        method: 'POST',
        bearer: await uploadJwt(),
        json: { hashes }
      })
      if (!Array.isArray(result)) {
        throw new PagesApiError({
          operation: PAGES_OPERATIONS.CHECK_MISSING,
          reason: PAGES_ERROR_REASONS.INVALID_RESPONSE
        })
      }
      return result
    },
    async upload(batch) {
      await call(PAGES_OPERATIONS.UPLOAD_ASSETS, '/pages/assets/upload', {
        method: 'POST',
        bearer: await uploadJwt(),
        json: batch.map(({ hash, base64, contentType }) => ({
          key: hash,
          value: base64,
          metadata: { contentType },
          base64: true
        }))
      })
    },
    async upsertHashes(hashes) {
      await call(PAGES_OPERATIONS.UPSERT_HASHES, '/pages/assets/upsert-hashes', {
        method: 'POST',
        bearer: await uploadJwt(),
        json: { hashes }
      })
    },
    async createDeployment({ manifest, branch, commitMessage }) {
      const form = new FormData()
      form.append('manifest', JSON.stringify(manifest))
      form.append('branch', branch)
      if (commitMessage) form.append('commit_message', commitMessage)
      const result = await call(PAGES_OPERATIONS.CREATE_DEPLOYMENT, `${projectPath}/deployments`, {
        method: 'POST',
        bearer: apiToken,
        body: form,
        // Deployment creation is non-idempotent: retrying a lost-response POST can
        // orphan an untracked deployment that trips foreign-deployment checks.
        retryable: false
      })
      if (!isValidDeploymentId(result?.id)) {
        throw new PagesApiError({
          operation: PAGES_OPERATIONS.CREATE_DEPLOYMENT,
          reason: PAGES_ERROR_REASONS.INVALID_DEPLOYMENT_ID
        })
      }
      return { id: result.id, url: typeof result?.url === 'string' ? result.url : null, branch }
    },
    // The project's most recent deployments, newest first (same token).
    async listDeployments() {
      const result = await call(PAGES_OPERATIONS.LIST_DEPLOYMENTS, `${projectPath}/deployments`, { bearer: apiToken })
      if (!Array.isArray(result)) {
        throw new PagesApiError({
          operation: PAGES_OPERATIONS.LIST_DEPLOYMENTS,
          reason: PAGES_ERROR_REASONS.INVALID_RESPONSE
        })
      }
      return result
    }
  }
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// Canonical storage boundary for Resplit FX (FBL-1968).
//
// Decouples FX reads and daily/backfill writes from the legacy 1,471-file
// fork-era Pages layout. The canonical `compact-v2` layout stores ONLY:
//   - snapshots/YYYY-MM-DD.json          (~4 KB/day, immutable, EUR-base, SHA-256 hashed)
//   - archive-years/YYYY.<sha16>.json    (content-addressed immutable yearly EUR-base rollup)
//   - archive-manifest.json              (~6-46 KB, single-point ETag CAS commit)
//   - archive-years/YYYY.json            (derived compatibility alias)
//   - meta.json                          (~6 KB, derived operational summary)
//   - latest.json                        (~4-6 KB, derived alias written last)
//
// All cross-rates (`to / from`) are computed deterministically at the Worker
// edge via `scripts/lib/cross-rate.js` (0-ULP IEEE-754 parity with legacy files).

import { normalizeISODate } from './date-utils.mjs'

export const COMPACT_SCHEMA_VERSION = 2
export const DEFAULT_FX_FETCH_TIMEOUT_MS = 10_000
export const MAX_FX_JSON_BYTES = 10 * 1024 * 1024
export const DEFAULT_MANIFEST_CACHE_TTL_MS = 60_000
export const MAX_CACHED_YEARS = 3

export const LATEST_KEY = 'latest.json'
export const MANIFEST_KEY = 'archive-manifest.json'
export const META_KEY = 'meta.json'

export function snapshotKey(date) {
  const normalizedDate = normalizeISODate(date, 'snapshot date')
  return `snapshots/${normalizedDate}.json`
}

export function yearKey(year, digestPrefix = null) {
  return digestPrefix ? `archive-years/${year}.${digestPrefix}.json` : `archive-years/${year}.json`
}

const YEAR_4D = /^\d{4}$/

export function resolveSafeYearKey(year, objectKey = null) {
  const normalizedYear = String(year || '')
  if (!YEAR_4D.test(normalizedYear)) {
    throw new Error(`Invalid FX archive year: ${normalizedYear}`)
  }
  if (!objectKey) return yearKey(normalizedYear)
  const expected = new RegExp(`^archive-years/${normalizedYear}(?:\\.[0-9a-f]{16})?\\.json$`)
  if (typeof objectKey !== 'string' || !expected.test(objectKey)) {
    throw new Error(`Unsafe FX archive year key for ${normalizedYear}: ${objectKey}`)
  }
  return objectKey
}

export class ImmutableSnapshotConflictError extends Error {
  constructor(date, message) {
    super(message || `Immutable FX snapshot ${date} already exists with different content`)
    this.name = 'ImmutableSnapshotConflictError'
    this.code = 'IMMUTABLE_SNAPSHOT_CONFLICT'
    this.date = date
  }
}

export class ManifestConflictError extends Error {
  constructor(message) {
    super(message || 'Concurrent FX archive manifest modification detected (ETag mismatch)')
    this.name = 'ManifestConflictError'
    this.code = 'MANIFEST_CONFLICT'
  }
}

export class DigestMismatchError extends Error {
  constructor(target, expected, actual) {
    super(`FX digest mismatch for ${target}: expected ${expected}, got ${actual}`)
    this.name = 'DigestMismatchError'
    this.code = 'DIGEST_MISMATCH'
    this.target = target
    this.expected = expected
    this.actual = actual
  }
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const SHA256_HEX = /^[0-9a-f]{64}$/

function toHex(buffer) {
  const bytes = new Uint8Array(buffer)
  let hex = ''
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0')
  }
  return hex
}

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

function canonicalValue(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalValue)
  }
  if (value && typeof value === 'object') {
    const sorted = {}
    for (const key of Object.keys(value).sort(compareCodeUnits)) {
      if (value[key] !== undefined) {
        sorted[key] = canonicalValue(value[key])
      }
    }
    return sorted
  }
  return value
}

export function canonicalizeRates(rates) {
  const sorted = {}
  const entries = Object.keys(rates || {}).map((key) => ({ key, lower: key.toLowerCase() }))
  entries.sort((a, b) => compareCodeUnits(a.lower, b.lower))
  for (const { key, lower } of entries) {
    const val = rates[key]
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
      sorted[lower] = val
    }
  }
  return sorted
}

export async function computeTextSha256(text) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(text))
  return toHex(digest)
}

/**
 * Deterministic SHA-256 over a daily snapshot's canonical rate identity:
 * `{ base: 'eur', coverage?, date, rates }` with sorted keys.
 * Independent of non-rate provenance fields (`generatedAt`, `sources`, etc.)
 * so `snapshots/{date}.json`, `latest.json`, and `archive-years/{year}.json`
 * entries share the exact same content digest.
 */
export async function computeSnapshotSha256({ date, base = 'eur', rates, coverage }) {
  const payload = {
    base: String(base || 'eur').toLowerCase(),
    ...(coverage !== undefined ? { coverage: canonicalValue(coverage) } : {}),
    date,
    rates: canonicalizeRates(rates),
  }
  return computeTextSha256(JSON.stringify(payload))
}

export async function verifySnapshotDigest(snapshot, expectedSha256 = null, label = 'snapshot') {
  const declared = typeof snapshot?.sha256 === 'string' ? snapshot.sha256 : null
  if (declared && !SHA256_HEX.test(declared)) {
    throw new DigestMismatchError(label, 'valid-sha256-hex', declared)
  }
  if (expectedSha256 && !SHA256_HEX.test(expectedSha256)) {
    throw new DigestMismatchError(label, 'valid-sha256-hex', expectedSha256)
  }
  if (!declared && !expectedSha256) {
    return null
  }
  const actual = await computeSnapshotSha256({
    date: snapshot.date,
    base: snapshot.base || 'eur',
    rates: snapshot.rates,
    ...(Object.hasOwn(snapshot, 'coverage') ? { coverage: snapshot.coverage } : {}),
  })
  if (declared && actual !== declared) {
    throw new DigestMismatchError(label, declared, actual)
  }
  if (expectedSha256 && actual !== expectedSha256) {
    throw new DigestMismatchError(label, expectedSha256, actual)
  }
  return actual
}

export async function verifyTextDigest(text, expectedSha256, label = 'object') {
  if (!expectedSha256) return null
  if (!SHA256_HEX.test(expectedSha256)) {
    throw new DigestMismatchError(label, 'valid-sha256-hex', expectedSha256)
  }
  const actual = await computeTextSha256(text)
  if (actual !== expectedSha256) {
    throw new DigestMismatchError(label, expectedSha256, actual)
  }
  return actual
}

/**
 * Bounded streaming JSON fetch enforcing `maxBytes` even on chunked responses
 * without a `Content-Length` header.
 */
export async function fetchTextBounded(
  url,
  fetchImpl,
  { timeoutMs = DEFAULT_FX_FETCH_TIMEOUT_MS, maxBytes = MAX_FX_JSON_BYTES } = {}
) {
  const effectiveTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_FX_FETCH_TIMEOUT_MS
  const response = await fetchImpl(url, {
    method: 'GET',
    cache: 'no-store',
    signal: AbortSignal.timeout(effectiveTimeoutMs),
  })

  if (!response.ok) {
    const error = new Error(`Fetch failed: ${response.status} ${url}`)
    error.status = response.status
    throw error
  }

  const contentLength = response.headers?.get?.('content-length')
  if (contentLength !== null && contentLength !== undefined) {
    const trimmedLength = String(contentLength).trim()
    if (/^\d+$/.test(trimmedLength) && BigInt(trimmedLength) > BigInt(maxBytes)) {
      throw new Error(`Fetch payload too large: ${trimmedLength} bytes > ${maxBytes} (${url})`)
    }
  }

  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const chunk = value instanceof Uint8Array
          ? value
          : new Uint8Array(value.buffer ?? value, value.byteOffset ?? 0, value.byteLength)
        total += chunk.byteLength
        if (total > maxBytes) {
          try {
            await reader.cancel('fx_payload_too_large')
          } catch {
            // Best-effort transport cancellation; still reject deterministically.
          }
          throw new Error(`Fetch payload too large: ${total} bytes > ${maxBytes} (${url})`)
        }
        chunks.push(chunk)
      }
    } finally {
      reader.releaseLock()
    }
    const bytes = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return {
      text: decoder.decode(bytes),
      etag: response.headers?.get?.('etag') ?? null,
    }
  }

  const text = await response.text()
  const byteLength = encoder.encode(text).byteLength
  if (byteLength > maxBytes) {
    throw new Error(`Fetch payload too large: ${byteLength} bytes > ${maxBytes} (${url})`)
  }
  return {
    text,
    etag: response.headers?.get?.('etag') ?? null,
  }
}

export function parseJsonObject(text, label) {
  const parsed = JSON.parse(text)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Malformed JSON object from ${label}`)
  }
  return parsed
}

function isPreconditionError(error) {
  return error?.status === 412 || error?.code === 'PRECONDITION_FAILED'
}

/**
 * Primary production store backed by a Cloudflare R2 bucket (`env.FX_ARCHIVE`).
 * Enforces bounded read sizes, SHA-256 content verification, immutable daily
 * snapshots (`onlyIf: { etagDoesNotMatch: '*' }`), and ETag CAS on manifest commits.
 */
export function createR2ArchiveStore(bucket, { maxBytes = MAX_FX_JSON_BYTES } = {}) {
  if (!bucket || typeof bucket.get !== 'function' || typeof bucket.put !== 'function') {
    throw new Error('R2 archive store requires a valid R2 bucket binding')
  }

  async function readObjectText(key) {
    const object = await bucket.get(key)
    if (!object) return null
    if (typeof object.size === 'number' && object.size > maxBytes) {
      throw new Error(`R2 payload too large: ${object.size} bytes > ${maxBytes} (${key})`)
    }
    const text = await object.text()
    const byteLength = encoder.encode(text).byteLength
    if (byteLength > maxBytes) {
      throw new Error(`R2 payload too large: ${byteLength} bytes > ${maxBytes} (${key})`)
    }
    return { text, etag: object.etag ?? null }
  }

  return {
    kind: 'r2',
    format: 'compact',

    async readManifest() {
      const obj = await readObjectText(MANIFEST_KEY)
      if (!obj) return null
      return {
        manifest: parseJsonObject(obj.text, MANIFEST_KEY),
        etag: obj.etag,
      }
    },

    async readLatest({ expectedSha256 = null } = {}) {
      const obj = await readObjectText(LATEST_KEY)
      if (!obj) return null
      const payload = parseJsonObject(obj.text, LATEST_KEY)
      await verifySnapshotDigest(payload, expectedSha256, LATEST_KEY)
      return payload
    },

    async readYearWithEtag(year, { expectedSha256 = null, objectKey = null } = {}) {
      const key = resolveSafeYearKey(year, objectKey)
      const obj = await readObjectText(key)
      if (!obj) return null
      await verifyTextDigest(obj.text, expectedSha256, key)
      return { payload: parseJsonObject(obj.text, key), etag: obj.etag }
    },

    async readYear(year, { expectedSha256 = null, objectKey = null } = {}) {
      const key = resolveSafeYearKey(year, objectKey)
      const obj = await readObjectText(key)
      if (!obj) {
        throw new Error(`FX archive year ${year} missing from R2 (${key})`)
      }
      await verifyTextDigest(obj.text, expectedSha256, key)
      return parseJsonObject(obj.text, key)
    },

    async readSnapshot(date, { expectedSha256 = null } = {}) {
      const key = snapshotKey(date)
      const obj = await readObjectText(key)
      if (!obj) return null
      const payload = parseJsonObject(obj.text, key)
      await verifySnapshotDigest(payload, expectedSha256, key)
      return payload
    },

    async readMeta() {
      const obj = await readObjectText(META_KEY)
      if (!obj) return null
      return parseJsonObject(obj.text, META_KEY)
    },

    async putSnapshotImmutable(date, text, sha256) {
      const key = snapshotKey(date)
      let result = null
      try {
        result = await bucket.put(key, text, {
          httpMetadata: {
            contentType: 'application/json; charset=utf-8',
            cacheControl: 'public, max-age=31536000, immutable',
          },
          customMetadata: {
            sha256,
            schemaVersion: String(COMPACT_SCHEMA_VERSION),
          },
          onlyIf: { etagDoesNotMatch: '*' },
        })
      } catch (error) {
        if (!isPreconditionError(error)) throw error
        result = null
      }

      if (result !== null && result !== undefined) {
        return { written: true, existing: false, key, sha256, etag: result.etag ?? null }
      }

      // Already exists: allow strictly idempotent retries with identical rate digest.
      const existing = await readObjectText(key)
      if (!existing) {
        throw new ImmutableSnapshotConflictError(date, `Snapshot ${date} rejected by precondition but unreadable`)
      }
      const existingPayload = parseJsonObject(existing.text, key)
      const existingSha256 = await computeSnapshotSha256({
        date: existingPayload.date,
        base: existingPayload.base || 'eur',
        rates: existingPayload.rates,
        ...(Object.hasOwn(existingPayload, 'coverage') ? { coverage: existingPayload.coverage } : {}),
      })
      if (existingSha256 !== sha256) {
        throw new ImmutableSnapshotConflictError(
          date,
          `Immutable FX snapshot ${date} already exists with digest ${existingSha256} != ${sha256}`
        )
      }
      return { written: false, existing: true, key, sha256: existingSha256, etag: existing.etag }
    },

    async putYearImmutable(year, text, sha256) {
      const key = yearKey(year, sha256.slice(0, 16))
      let result = null
      try {
        result = await bucket.put(key, text, {
          httpMetadata: {
            contentType: 'application/json; charset=utf-8',
            cacheControl: 'public, max-age=31536000, immutable',
          },
          customMetadata: {
            sha256,
            schemaVersion: String(COMPACT_SCHEMA_VERSION),
          },
          onlyIf: { etagDoesNotMatch: '*' },
        })
      } catch (error) {
        if (!isPreconditionError(error)) throw error
        result = null
      }
      if (result !== null && result !== undefined) {
        return { written: true, existing: false, key, sha256, etag: result.etag ?? null }
      }
      const existing = await readObjectText(key)
      if (!existing) {
        throw new ManifestConflictError(`Immutable year bundle ${key} rejected by precondition but unreadable`)
      }
      await verifyTextDigest(existing.text, sha256, key)
      return { written: false, existing: true, key, sha256, etag: existing.etag }
    },

    async putYear(year, text, sha256, { expectedEtag } = {}) {
      const key = yearKey(year)
      const onlyIf = expectedEtag === undefined
        ? undefined
        : expectedEtag
          ? { etagMatches: expectedEtag }
          : { etagDoesNotMatch: '*' }
      let result = null
      try {
        result = await bucket.put(key, text, {
          httpMetadata: {
            contentType: 'application/json; charset=utf-8',
            cacheControl: 'public, max-age=300, stale-while-revalidate=86400',
          },
          customMetadata: {
            sha256,
            schemaVersion: String(COMPACT_SCHEMA_VERSION),
          },
          ...(onlyIf ? { onlyIf } : {}),
        })
      } catch (error) {
        if (!isPreconditionError(error)) throw error
        result = null
      }
      if (onlyIf && (result === null || result === undefined)) {
        throw new ManifestConflictError(
          `Archive year ${year} ETag mismatch during write; refusing to clobber concurrent update`
        )
      }
      return { key, sha256, etag: result?.etag ?? null }
    },

    async putLatest(text, sha256) {
      const result = await bucket.put(LATEST_KEY, text, {
        httpMetadata: {
          contentType: 'application/json; charset=utf-8',
          cacheControl: 'public, max-age=300, stale-while-revalidate=86400',
        },
        customMetadata: {
          sha256,
          schemaVersion: String(COMPACT_SCHEMA_VERSION),
        },
      })
      return { key: LATEST_KEY, sha256, etag: result?.etag ?? null }
    },

    async putMeta(text, sha256) {
      const result = await bucket.put(META_KEY, text, {
        httpMetadata: {
          contentType: 'application/json; charset=utf-8',
          cacheControl: 'public, max-age=300, stale-while-revalidate=86400',
        },
        customMetadata: {
          sha256,
          schemaVersion: String(COMPACT_SCHEMA_VERSION),
        },
      })
      return { key: META_KEY, sha256, etag: result?.etag ?? null }
    },

    async commitManifest(text, { expectedEtag = null, sha256 = '' } = {}) {
      const onlyIf = expectedEtag
        ? { etagMatches: expectedEtag }
        : { etagDoesNotMatch: '*' }
      let result = null
      try {
        result = await bucket.put(MANIFEST_KEY, text, {
          httpMetadata: {
            contentType: 'application/json; charset=utf-8',
            cacheControl: 'public, max-age=60, stale-while-revalidate=86400',
          },
          customMetadata: {
            ...(sha256 ? { sha256 } : {}),
            schemaVersion: String(COMPACT_SCHEMA_VERSION),
          },
          onlyIf,
        })
      } catch (error) {
        if (!isPreconditionError(error)) throw error
        result = null
      }
      if (result === null || result === undefined) {
        throw new ManifestConflictError(
          expectedEtag
            ? `Manifest ETag ${expectedEtag} no longer matches live archive; refusing concurrent overwrite`
            : 'Manifest already exists on cold-start commit; refusing concurrent overwrite'
        )
      }
      return { key: MANIFEST_KEY, etag: result.etag ?? null, sha256 }
    },
  }
}

/**
 * Read-only HTTP archive store supporting BOTH:
 *   - `format: 'compact'` (off-the-fork compact EUR-base layout on an R2 custom
 *     domain like `https://fx-archive.resplit.app` or clean compact CDN)
 *   - `format: 'legacy'` (transition-only compatibility with legacy Pages URLs)
 */
export function createHttpArchiveStore({
  baseUrl,
  fetchImpl = fetch,
  format = 'legacy',
  timeoutMs = DEFAULT_FX_FETCH_TIMEOUT_MS,
  maxBytes = MAX_FX_JSON_BYTES,
}) {
  const normalizedBase = String(baseUrl || '').replace(/\/+$/, '')
  const normalizedFormat = format === 'compact' ? 'compact' : 'legacy'

  return {
    kind: 'http',
    format: normalizedFormat,
    baseUrl: normalizedBase,

    async readManifest() {
      const path = normalizedFormat === 'compact' ? `/${MANIFEST_KEY}` : '/archive-manifest.min.json'
      const url = `${normalizedBase}${path}`
      const { text, etag } = await fetchTextBounded(url, fetchImpl, { timeoutMs, maxBytes })
      return {
        manifest: parseJsonObject(text, url),
        etag,
      }
    },

    async readLatest({ expectedSha256 = null } = {}) {
      if (normalizedFormat !== 'compact') {
        return null
      }
      const url = `${normalizedBase}/${LATEST_KEY}`
      const { text } = await fetchTextBounded(url, fetchImpl, { timeoutMs, maxBytes })
      const payload = parseJsonObject(text, url)
      await verifySnapshotDigest(payload, expectedSha256, url)
      return payload
    },

    async readLatestForCurrency(fromCode) {
      const url = `${normalizedBase}/latest/${String(fromCode).toLowerCase()}.json`
      const { text } = await fetchTextBounded(url, fetchImpl, { timeoutMs, maxBytes })
      return parseJsonObject(text, url)
    },

    async readYear(year, { expectedSha256 = null, objectKey = null } = {}) {
      const path = normalizedFormat === 'compact'
        ? `/${resolveSafeYearKey(year, objectKey)}`
        : `/archive-years/${resolveSafeYearKey(year).slice('archive-years/'.length, -'.json'.length)}.min.json`
      const url = `${normalizedBase}${path}`
      const { text } = await fetchTextBounded(url, fetchImpl, { timeoutMs, maxBytes })
      if (normalizedFormat === 'compact') {
        await verifyTextDigest(text, expectedSha256, url)
      }
      return parseJsonObject(text, url)
    },

    async readSnapshot(date, { expectedSha256 = null } = {}) {
      const path = normalizedFormat === 'compact'
        ? `/${snapshotKey(date)}`
        : `/archive/${date}.min.json`
      const url = `${normalizedBase}${path}`
      const { text } = await fetchTextBounded(url, fetchImpl, { timeoutMs, maxBytes })
      const payload = parseJsonObject(text, url)
      await verifySnapshotDigest(payload, expectedSha256, url)
      return payload
    },
  }
}

/**
 * Isolate-scoped bounded RAM cache over any read-capable `FxArchiveStore`.
 * Parsed year bundles are keyed by `(year, expectedSha256 || cacheTag)` so
 * historical years parse once per isolate and the active year invalidates the
 * instant the manifest digest or `latestDate` advances.
 */
export function createCachedArchiveStore(
  inner,
  {
    manifestTtlMs = DEFAULT_MANIFEST_CACHE_TTL_MS,
    latestTtlMs = DEFAULT_MANIFEST_CACHE_TTL_MS,
    maxCachedYears = MAX_CACHED_YEARS,
    now = () => Date.now(),
  } = {}
) {
  /** @type {{ value: { manifest: unknown, etag: string | null }, expiresAt: number } | null} */
  let manifestEntry = null
  /** @type {{ value: unknown, expiresAt: number } | null} */
  let latestEntry = null
  /** @type {Map<string, unknown>} */
  const yearCache = new Map()
  const stats = {
    manifestHits: 0,
    manifestMisses: 0,
    latestHits: 0,
    latestMisses: 0,
    yearHits: 0,
    yearMisses: 0,
  }

  function rememberYear(cacheKey, payload) {
    if (yearCache.has(cacheKey)) {
      yearCache.delete(cacheKey)
    }
    yearCache.set(cacheKey, payload)
    while (yearCache.size > maxCachedYears) {
      const oldestKey = yearCache.keys().next().value
      yearCache.delete(oldestKey)
    }
  }

  return {
    kind: inner.kind,
    format: inner.format,
    stats,

    invalidate() {
      manifestEntry = null
      latestEntry = null
      yearCache.clear()
    },

    async readManifest() {
      const current = now()
      if (manifestEntry && current < manifestEntry.expiresAt) {
        stats.manifestHits += 1
        return manifestEntry.value
      }
      stats.manifestMisses += 1
      const loaded = await inner.readManifest()
      if (loaded && manifestTtlMs > 0) {
        manifestEntry = { value: loaded, expiresAt: current + manifestTtlMs }
      }
      return loaded
    },

    async readLatest(options = {}) {
      const current = now()
      if (!options.expectedSha256 && latestEntry && current < latestEntry.expiresAt) {
        stats.latestHits += 1
        return latestEntry.value
      }
      stats.latestMisses += 1
      const loaded = await inner.readLatest(options)
      if (loaded && latestTtlMs > 0 && !options.expectedSha256) {
        latestEntry = { value: loaded, expiresAt: current + latestTtlMs }
      }
      return loaded
    },

    async readLatestForCurrency(fromCode) {
      return inner.readLatestForCurrency(fromCode)
    },

    async readYear(year, options = {}) {
      const versionTag = options.expectedSha256 || options.objectKey || options.cacheTag || null
      if (versionTag && maxCachedYears > 0) {
        const cacheKey = `${year}:${versionTag}`
        if (yearCache.has(cacheKey)) {
          stats.yearHits += 1
          const cached = yearCache.get(cacheKey)
          yearCache.delete(cacheKey)
          yearCache.set(cacheKey, cached)
          return cached
        }
        stats.yearMisses += 1
        const loaded = await inner.readYear(year, options)
        rememberYear(cacheKey, loaded)
        return loaded
      }
      stats.yearMisses += 1
      return inner.readYear(year, options)
    },

    async readSnapshot(date, options = {}) {
      return inner.readSnapshot(date, options)
    },
  }
}

/**
 * Deterministic in-memory Cloudflare R2 bucket double for offline tests.
 * Honors `onlyIf.etagMatches`, `onlyIf.etagDoesNotMatch: '*'`, object size,
 * and supports fault injection (`failOnPutKey`, `onBeforePut`) to test
 * partial-write recovery and concurrent CAS races.
 */
export function createMemoryR2Bucket(initialEntries = {}) {
  /** @type {Map<string, { text: string, etag: string, size: number, httpMetadata?: unknown, customMetadata?: unknown }>} */
  const objects = new Map()
  let versionCounter = 0

  function nextEtag(key) {
    versionCounter += 1
    return `etag-${versionCounter}-${key}`
  }

  for (const [key, value] of Object.entries(initialEntries)) {
    const text = typeof value === 'string' ? value : JSON.stringify(value)
    objects.set(key, {
      text,
      etag: nextEtag(key),
      size: encoder.encode(text).byteLength,
    })
  }

  const bucket = {
    objects,
    putLog: [],
    getLog: [],
    failOnPutKey: null,
    onBeforePut: null,

    async get(key) {
      bucket.getLog.push(key)
      const entry = objects.get(key)
      if (!entry) return null
      return {
        key,
        etag: entry.etag,
        size: entry.size,
        httpMetadata: entry.httpMetadata,
        customMetadata: entry.customMetadata,
        async text() {
          return entry.text
        },
        async json() {
          return JSON.parse(entry.text)
        },
      }
    },

    async put(key, value, options = {}) {
      if (typeof bucket.onBeforePut === 'function') {
        await bucket.onBeforePut(key, value, options)
      }
      if (bucket.failOnPutKey && (bucket.failOnPutKey === key || (bucket.failOnPutKey instanceof RegExp && bucket.failOnPutKey.test(key)))) {
        throw new Error(`Injected R2 put failure on ${key}`)
      }
      const existing = objects.get(key)
      const onlyIf = options?.onlyIf
      if (onlyIf) {
        if (onlyIf.etagDoesNotMatch === '*' && existing) {
          return null
        }
        if (onlyIf.etagMatches !== undefined) {
          if (!existing || existing.etag !== onlyIf.etagMatches) {
            return null
          }
        }
      }
      const text = typeof value === 'string' ? value : decoder.decode(value)
      const etag = nextEtag(key)
      const record = {
        text,
        etag,
        size: encoder.encode(text).byteLength,
        httpMetadata: options?.httpMetadata,
        customMetadata: options?.customMetadata,
      }
      objects.set(key, record)
      bucket.putLog.push({ key, bytes: record.size, etag, onlyIf: onlyIf ?? null })
      return { key, etag, size: record.size }
    },

    async delete(key) {
      objects.delete(key)
    },

    async list({ prefix = '' } = {}) {
      const matched = []
      for (const [key, entry] of objects.entries()) {
        if (key.startsWith(prefix)) {
          matched.push({ key, etag: entry.etag, size: entry.size })
        }
      }
      matched.sort((a, b) => a.key.localeCompare(b.key))
      return { objects: matched, truncated: false }
    },
  }

  return bucket
}

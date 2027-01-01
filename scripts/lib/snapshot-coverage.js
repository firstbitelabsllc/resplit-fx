// Coverage metadata for archived EUR-base snapshots.
//
// A snapshot without `coverage` is a normal publisher snapshot. A backfilled
// snapshot carries `coverage`: the hash-bound dated source it was built from and
// one disposition per required currency (include, derive or withhold, each with
// its reviewed reason). The dispositions are the only record of the required
// set, derivations and absences. `complete` is false whenever any code is
// withheld, so a present archive date never implies a full rate table.

const { BASE_SELF_RATE_EPSILON } = require('./sources')

// Non-independent local codes that may mirror their anchor only when the dated
// source omits them. Independent market rates are never derived.
const ALLOWED_DERIVATIONS = Object.freeze({ fok: 'dkk', kid: 'aud' })
const DISPOSITION_KEYS = Object.freeze({
  include: ['action', 'code', 'reason'],
  derive: ['action', 'code', 'reason', 'sourceCode'],
  withhold: ['action', 'code', 'reason']
})
const COVERAGE_KEYS = ['complete', 'dispositions', 'planSha256', 'source']
const SOURCE_KEYS = ['base', 'date', 'retrievedAt', 'sha256', 'url']
const MAX_REASON_LENGTH = 512

function validateSnapshotCoverage(snapshot) {
  ensure(isPlainObject(snapshot), 'recovery snapshot must be a JSON object')
  const label = `snapshot ${snapshot.date}`
  ensure(isIsoDate(snapshot.date), `${label}: invalid date`)
  ensure(snapshot.base === 'eur', `${label}: base must be eur`)
  const { coverage, rates } = snapshot
  ensure(isPlainObject(rates), `${label}: rates must be an object`)
  ensure(hasExactKeys(coverage, COVERAGE_KEYS), `${label}: coverage must contain exactly ${COVERAGE_KEYS.join(', ')}`)

  const { dispositions } = coverage
  ensure(Array.isArray(dispositions), `${label}: dispositions must be an array`)
  ensure(
    isSortedUniqueCodeList(dispositions.map((entry) => entry?.code)) &&
      dispositions.some((entry) => entry.code === 'eur'),
    `${label}: dispositions must name sorted unique lowercase codes including eur`
  )
  const byCode = new Map(dispositions.map((entry) => [entry.code, entry]))
  for (const [code, rate] of Object.entries(rates)) {
    ensure(byCode.has(code), `${label}: rate ${code} has no disposition`)
    ensure(isPositiveRate(rate), `${label}: rate ${code} must be a positive finite number`)
  }

  let withheld = 0
  for (const entry of dispositions) {
    const { action, code } = entry
    ensure(
      Object.hasOwn(DISPOSITION_KEYS, action) && hasExactKeys(entry, DISPOSITION_KEYS[action]),
      `${label}: ${code} disposition must be include, derive or withhold with exactly its fields`
    )
    ensure(isReason(entry.reason), `${label}: ${code} needs a non-empty single-line reason`)
    if (action === 'withhold') {
      ensure(code !== 'eur', `${label}: eur is the base and cannot be withheld`)
      ensure(!Object.hasOwn(rates, code), `${label}: withheld ${code} also has a rate`)
      withheld += 1
      continue
    }
    ensure(Object.hasOwn(rates, code), `${label}: ${action} ${code} has no rate`)
    if (action === 'derive') {
      const { sourceCode } = entry
      ensure(
        Object.hasOwn(ALLOWED_DERIVATIONS, code) && ALLOWED_DERIVATIONS[code] === sourceCode,
        `${label}: derivation ${code}<-${sourceCode} is not allowlisted`
      )
      ensure(byCode.get(sourceCode)?.action === 'include', `${label}: derived ${code} anchor ${sourceCode} must be included`)
      ensure(rates[code] === rates[sourceCode], `${label}: derived ${code} must equal its ${sourceCode} anchor rate`)
    }
  }
  ensure(Math.abs(rates.eur - 1) <= BASE_SELF_RATE_EPSILON, `${label}: EUR self-rate must equal 1`)
  ensure(
    coverage.complete === (withheld === 0),
    `${label}: complete must be ${withheld === 0} when ${withheld} code(s) are withheld`
  )

  const { source } = coverage
  ensure(hasExactKeys(source, SOURCE_KEYS), `${label}: source must contain exactly ${SOURCE_KEYS.join(', ')}`)
  ensure(
    isDatedHttpsUrl(source.url, snapshot.date),
    `${label}: source url must be an https dated-source URL naming ${snapshot.date}`
  )
  ensure(isSha256(source.sha256), `${label}: source sha256 must be 64 lowercase hex characters`)
  ensure(source.date === snapshot.date, `${label}: source date ${source.date} does not match`)
  ensure(source.base === 'eur', `${label}: source base must be eur, got ${source.base}`)
  ensure(isRetrievalTimestamp(source.retrievedAt), `${label}: source retrievedAt must be a valid timestamp with timezone`)
  ensure(isSha256(coverage.planSha256), `${label}: planSha256 must be 64 lowercase hex characters`)
  return coverage
}

function withheldCodes(coverage) {
  return (coverage?.dispositions ?? []).filter((entry) => entry.action === 'withhold').map((entry) => entry.code)
}

// Every currency a snapshot is accountable for: its rates plus, for a
// recovery snapshot, every code it holds a disposition for (including withheld).
function snapshotCurrencyCodes(snapshot) {
  const codes = Object.keys(snapshot?.rates || {}).map((code) => code.toLowerCase())
  if (Array.isArray(snapshot?.coverage?.dispositions)) {
    codes.push(...snapshot.coverage.dispositions.map((entry) => entry.code))
  }
  return [...new Set(codes)].sort((left, right) => left.localeCompare(right))
}

function isReason(value) {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    value.length <= MAX_REASON_LENGTH &&
    !/[\u0000-\u001f]/.test(value)
  )
}

function isSortedUniqueCodeList(codes) {
  return (
    Array.isArray(codes) &&
    codes.every((code, index) => typeof code === 'string' && /^[a-z]{3}$/.test(code) && (index === 0 || codes[index - 1] < code))
  )
}

function isPositiveRate(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

function isDatedHttpsUrl(value, date) {
  if (typeof value !== 'string' || /[\u0000-\u001f\s]/.test(value) || !value.includes(date)) {
    return false
  }
  try {
    const parsed = new URL(value)
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname.length > 0 &&
      parsed.username === '' &&
      parsed.password === ''
    )
  } catch {
    return false
  }
}

function isSha256(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

function isRetrievalTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)) return false
  return isIsoDate(value.slice(0, 10)) && Number.isFinite(Date.parse(value))
}

function isIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function hasExactKeys(value, keys) {
  if (!isPlainObject(value)) return false
  const actual = Object.keys(value).sort()
  const expected = [...keys].sort()
  return actual.length === expected.length && actual.every((key, index) => key === expected[index])
}

function ensure(condition, message) {
  if (!condition) {
    throw new Error(message)
  }
}

module.exports = {
  ALLOWED_DERIVATIONS,
  hasExactKeys,
  isIsoDate,
  isPlainObject,
  isPositiveRate,
  isReason,
  isRetrievalTimestamp,
  isSha256,
  snapshotCurrencyCodes,
  validateSnapshotCoverage,
  withheldCodes
}

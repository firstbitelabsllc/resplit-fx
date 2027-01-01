#!/usr/bin/env node

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const { BASE_SELF_RATE_EPSILON } = require('./lib/sources')
const {
  ALLOWED_DERIVATIONS,
  hasExactKeys,
  isIsoDate,
  isPlainObject,
  isPositiveRate,
  isReason,
  isRetrievalTimestamp,
  isSha256,
  validateSnapshotCoverage,
  withheldCodes,
} = require('./lib/snapshot-coverage')

const PLAN_KEYS = ['base', 'codes', 'date', 'source']
const PLAN_SOURCE_KEYS = ['file', 'retrievedAt', 'sha256', 'url']
const ACTIONS = new Set(['derive', 'include', 'withhold'])

if (require.main === module) {
  main().then((exitCode) => {
    process.exitCode = exitCode
  }).catch((error) => {
    console.error(`backfill-history-snapshots: FAILED\n${error.stack || error.message}`)
    process.exitCode = 1
  })
}

async function main({
  argv = process.argv.slice(2),
  cwd = process.cwd(),
  stdout = process.stdout,
  stderr = process.stderr,
  fsImpl = fs,
} = {}) {
  const options = parseArgs(argv)
  const requiredCodes = loadRequiredCodes(path.resolve(cwd, options.reference), fsImpl)
  const outputDir = path.resolve(cwd, options.outputDir)

  const snapshots = []
  const refusals = []
  for (const recoveryPath of options.recoveryPaths) {
    try {
      snapshots.push(buildRecoverySnapshot({
        planPath: path.resolve(cwd, recoveryPath),
        partial: options.partial,
        requiredCodes,
        fsImpl,
      }))
    } catch (error) {
      refusals.push(`${recoveryPath}: ${error.message}`)
    }
  }

  const dates = snapshots.map((snapshot) => snapshot.date)
  const duplicateDates = [...new Set(dates.filter((date, index) => dates.indexOf(date) !== index))]
  if (duplicateDates.length > 0) {
    refusals.push(`duplicate date(s) in batch: ${duplicateDates.join(', ')}`)
  }
  for (const date of new Set(dates)) {
    const filePath = path.join(outputDir, `${date}.json`)
    if (fsImpl.existsSync(filePath)) {
      refusals.push(`${path.relative(cwd, filePath)} already exists; archive snapshots are immutable`)
    }
  }

  if (refusals.length > 0) {
    for (const refusal of refusals) {
      stderr.write(`${refusal}\n`)
    }
    stderr.write(`backfill-history-snapshots: refused ${options.recoveryPaths.length} recovery plan(s); nothing written\n`)
    return 2
  }

  for (const snapshot of snapshots) {
    stdout.write(`${formatSnapshotSummary(snapshot)}\n`)
  }
  const relativeOutputDir = path.relative(cwd, outputDir) || '.'
  if (!options.write) {
    stdout.write(
      `backfill-history-snapshots: ready to write ${snapshots.length} snapshot(s) to ${relativeOutputDir} (dry-run; pass --write)\n`
    )
    return 0
  }

  writeSnapshotsAtomically({ snapshots, outputDir, fsImpl })
  stdout.write(`backfill-history-snapshots: wrote ${snapshots.length} snapshot(s) to ${relativeOutputDir}\n`)
  return 0
}

function parseArgs(argv) {
  const options = {
    outputDir: 'snapshot-archive',
    partial: false,
    recoveryPaths: [],
    reference: null,
    write: false,
  }

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--recovery') {
      options.recoveryPaths.push(readValue(argv, ++index, arg))
    } else if (arg === '--reference') {
      options.reference = readValue(argv, ++index, arg)
    } else if (arg === '--output-dir') {
      options.outputDir = readValue(argv, ++index, arg)
    } else if (arg === '--partial') {
      options.partial = true
    } else if (arg === '--write') {
      options.write = true
    } else if (arg === '--overwrite') {
      throw new Error('Archive snapshots are immutable; --overwrite is not supported')
    } else if (arg === '--help' || arg === '-h') {
      throw new Error(usage())
    } else {
      throw new Error(`Unknown argument: ${arg}\n${usage()}`)
    }
  }

  if (!options.reference) {
    throw new Error(`--reference is required so the backfill uses an explicit package contract\n${usage()}`)
  }
  if (options.recoveryPaths.length === 0) {
    throw new Error(`at least one --recovery plan is required\n${usage()}`)
  }
  return options
}

function readValue(argv, index, flag) {
  const value = argv[index]
  if (typeof value !== 'string' || value.length === 0 || value.startsWith('--')) {
    throw new Error(`${flag} requires a value`)
  }
  return value
}

function usage() {
  return [
    'Usage: node scripts/backfill-history-snapshots.js --reference snapshot-archive/yyyy-mm-dd.json',
    '       --recovery plan.json [--recovery plan.json ...] [--partial] [--output-dir snapshot-archive] [--write]',
    '',
    'Builds EUR-base archive snapshots from hash-bound dated EUR source files. A plan names',
    '{ date, base: "eur", source: { url, sha256, file, retrievedAt } }. By default every reference currency',
    'must be present (fok<-dkk and kid<-aud may mirror their anchor when missing upstream).',
    '--partial requires plan.codes to give every reference currency an include, derive or',
    'withhold action with a reason; withheld codes stay absent and the snapshot is marked',
    'incomplete. Dry-run is the default; existing snapshots are never replaced.',
  ].join('\n')
}

function loadRequiredCodes(referencePath, fsImpl = fs) {
  const reference = JSON.parse(fsImpl.readFileSync(referencePath, 'utf8'))
  ensure(
    isIsoDate(reference?.date) && reference.base === 'eur' && isPlainObject(reference.rates),
    `Reference ${referencePath} must be a dated EUR-base archive snapshot`
  )
  if (reference.coverage !== undefined) {
    return validateSnapshotCoverage(reference).dispositions.map((entry) => entry.code)
  }
  const codes = Object.keys(reference.rates).sort()
  ensure(
    codes.includes('eur') && codes.every((code) => /^[a-z]{3}$/.test(code)),
    `Reference ${referencePath} must list lowercase currency codes including eur`
  )
  return codes
}

function buildRecoverySnapshot({ planPath, partial, requiredCodes, fsImpl = fs }) {
  const planBytes = fsImpl.readFileSync(planPath)
  const plan = parseJson(planBytes, 'recovery plan')
  ensure(isPlainObject(plan), 'recovery plan must be a JSON object')
  const unsupported = Object.keys(plan).filter((key) => !PLAN_KEYS.includes(key))
  ensure(unsupported.length === 0, `recovery plan has unsupported field(s): ${unsupported.join(', ')}`)
  ensure(isIsoDate(plan.date), `recovery plan date must be a real yyyy-mm-dd date, got ${plan.date}`)
  ensure(plan.base === 'eur', `recovery plan base must be eur, got ${plan.base}`)
  ensure(hasExactKeys(plan.source, PLAN_SOURCE_KEYS), 'recovery plan source must contain exactly file, retrievedAt, sha256, url')
  ensure(isSha256(plan.source.sha256), 'recovery plan source sha256 must be 64 lowercase hex characters')
  ensure(isRetrievalTimestamp(plan.source.retrievedAt), 'recovery plan source retrievedAt must be a valid timestamp with timezone')
  ensure(
    partial === (plan.codes !== undefined),
    partial
      ? '--partial requires plan.codes with a disposition for every reference currency'
      : 'per-code dispositions require explicit --partial'
  )

  ensure(
    typeof plan.source.file === 'string' && plan.source.file.trim().length > 0 && !plan.source.file.includes('\0'),
    'recovery plan source file must be a non-empty path'
  )
  const sourceBytes = fsImpl.readFileSync(path.resolve(path.dirname(planPath), plan.source.file))
  const sourceSha256 = sha256(sourceBytes)
  ensure(
    sourceSha256 === plan.source.sha256,
    `dated source sha256 ${sourceSha256} does not match recovery plan ${plan.source.sha256}`
  )
  const sourceRates = parseDatedEurSource(parseJson(sourceBytes, 'dated source'), plan.date, requiredCodes)
  const dispositions = partial
    ? readDispositions(plan.codes, requiredCodes)
    : inferCompleteDispositions(sourceRates, requiredCodes)

  const rates = {}
  const entries = []
  for (const code of requiredCodes) {
    const disposition = dispositions[code]
    if (disposition.action === 'include') {
      ensure(Object.hasOwn(sourceRates, code), `${code} is marked include but the dated source has no ${code} rate`)
      rates[code] = sourceRates[code]
    } else if (disposition.action === 'derive') {
      const { sourceCode } = disposition
      ensure(
        Object.hasOwn(ALLOWED_DERIVATIONS, code) && ALLOWED_DERIVATIONS[code] === sourceCode,
        `${code}<-${sourceCode} is not an allowlisted derivation`
      )
      ensure(!Object.hasOwn(sourceRates, code), `${code} is in the dated source; derive it only when missing upstream`)
      ensure(
        dispositions[sourceCode]?.action === 'include' && Object.hasOwn(sourceRates, sourceCode),
        `${code} anchor ${sourceCode} must be included from the dated source`
      )
      rates[code] = sourceRates[sourceCode]
    } else {
      ensure(code !== 'eur', 'eur is the base and cannot be withheld')
    }
    const { action, reason, sourceCode } = disposition
    entries.push(action === 'derive' ? { code, action, sourceCode, reason } : { code, action, reason })
  }

  const snapshot = {
    date: plan.date,
    base: 'eur',
    rates,
    coverage: {
      complete: entries.every((entry) => entry.action !== 'withhold'),
      dispositions: entries,
      source: {
        url: plan.source.url,
        sha256: sourceSha256,
        retrievedAt: plan.source.retrievedAt,
        date: plan.date,
        base: 'eur',
      },
      planSha256: sha256(planBytes),
    },
  }
  validateSnapshotCoverage(snapshot)
  return snapshot
}

function parseDatedEurSource(payload, date, requiredCodes) {
  ensure(isPlainObject(payload), 'dated source must be a JSON object')
  ensure(payload.date === date, `dated source date ${payload.date} does not match recovery date ${date}`)
  const hasEurTable = Object.hasOwn(payload, 'eur')
  ensure(hasEurTable !== Object.hasOwn(payload, 'rates'), 'dated source must carry exactly one EUR rate table (eur or rates)')
  ensure(
    hasEurTable ? payload.base === undefined : payload.base === 'eur',
    `dated source base must be eur, got ${payload.base ?? 'an undeclared rates table'}`
  )
  const table = hasEurTable ? payload.eur : payload.rates
  ensure(isPlainObject(table), 'dated source rate table must be an object')

  const ratesByCode = new Map()
  for (const [rawCode, rate] of Object.entries(table)) {
    const code = rawCode.toLowerCase()
    ensure(!ratesByCode.has(code), `dated source repeats ${code} with different casing`)
    ratesByCode.set(code, rate)
  }
  const rates = {}
  for (const code of requiredCodes) {
    if (!ratesByCode.has(code)) continue
    const rate = ratesByCode.get(code)
    ensure(isPositiveRate(rate), `dated source rate ${code} must be a positive finite number, got ${JSON.stringify(rate)}`)
    rates[code] = rate
  }
  ensure(
    Object.hasOwn(rates, 'eur') && Math.abs(rates.eur - 1) <= BASE_SELF_RATE_EPSILON,
    'dated source EUR self-rate must equal 1'
  )
  return rates
}

function readDispositions(codes, requiredCodes) {
  ensure(isPlainObject(codes), 'plan.codes must map every reference currency to a disposition')
  const required = new Set(requiredCodes)
  const unknown = Object.keys(codes).filter((code) => !required.has(code))
  ensure(unknown.length === 0, `plan.codes names currencies outside the reference set: ${unknown.join(', ')}`)
  const unexplained = requiredCodes.filter((code) => !Object.hasOwn(codes, code))
  ensure(unexplained.length === 0, `missing disposition for required code(s): ${unexplained.join(', ')}`)

  for (const code of requiredCodes) {
    const entry = codes[code]
    ensure(isPlainObject(entry) && ACTIONS.has(entry.action), `${code} needs action include, derive or withhold`)
    ensure(
      hasExactKeys(entry, entry.action === 'derive' ? ['action', 'reason', 'sourceCode'] : ['action', 'reason']),
      `${code} has unsupported disposition fields`
    )
    ensure(isReason(entry.reason), `${code} needs a non-empty single-line reason`)
  }
  return codes
}

function inferCompleteDispositions(sourceRates, requiredCodes) {
  const dispositions = {}
  const missing = []
  for (const code of requiredCodes) {
    if (Object.hasOwn(sourceRates, code)) {
      dispositions[code] = { action: 'include', reason: 'present in dated source' }
    } else if (Object.hasOwn(ALLOWED_DERIVATIONS, code) && Object.hasOwn(sourceRates, ALLOWED_DERIVATIONS[code])) {
      dispositions[code] = {
        action: 'derive',
        sourceCode: ALLOWED_DERIVATIONS[code],
        reason: `absent from dated source; allowlisted 1:1 mirror of ${ALLOWED_DERIVATIONS[code]}`,
      }
    } else {
      missing.push(code)
    }
  }
  ensure(
    missing.length === 0,
    `incomplete: dated source lacks ${missing.length} required code(s): ${missing.join(', ')}`
  )
  return dispositions
}

// Publish each file by hard-linking a fully written temp file into place: the
// link fails rather than replacing an existing snapshot, and a failure part way
// through removes every file this batch created.
function writeSnapshotsAtomically({ snapshots, outputDir, fsImpl = fs }) {
  const resolvedOutDir = path.resolve(outputDir)
  for (const snapshot of snapshots) {
    ensure(
      isIsoDate(snapshot?.date),
      `snapshot date must be a valid yyyy-mm-dd date, got ${String(snapshot?.date)}`
    )
  }
  fsImpl.mkdirSync(resolvedOutDir, { recursive: true })
  if (typeof fsImpl.lstatSync === 'function' && fsImpl.lstatSync(resolvedOutDir).isSymbolicLink()) {
    throw new Error(`Refusing to write snapshots into symlinked directory: ${resolvedOutDir}`)
  }
  const created = []
  try {
    for (const snapshot of snapshots) {
      const fileName = `${snapshot.date}.json`
      const filePath = path.resolve(resolvedOutDir, fileName)
      const rel = path.relative(resolvedOutDir, filePath)
      ensure(
        rel === fileName && !rel.startsWith('..') && !path.isAbsolute(rel),
        `snapshot output path escapes output directory: ${snapshot.date}`
      )
      const tempPath = path.join(resolvedOutDir, `.${snapshot.date}.json.${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`)
      try {
        fsImpl.writeFileSync(tempPath, `${JSON.stringify(snapshot, null, 2)}\n`, { flag: 'wx' })
        fsImpl.linkSync(tempPath, filePath)
        created.push(filePath)
      } finally {
        fsImpl.rmSync(tempPath, { force: true })
      }
    }
  } catch (error) {
    const leftovers = []
    for (const filePath of created.reverse()) {
      try {
        fsImpl.rmSync(filePath)
      } catch {
        leftovers.push(filePath)
      }
    }
    if (leftovers.length > 0) {
      error.message += `; rollback could not remove ${leftovers.join(', ')}`
    }
    throw error
  }
}

function formatSnapshotSummary(snapshot) {
  const { coverage } = snapshot
  const absent = withheldCodes(coverage)
  const derived = coverage.dispositions
    .filter((entry) => entry.action === 'derive')
    .map((entry) => `${entry.code}<-${entry.sourceCode}`)
  return [
    `${snapshot.date}:`,
    `count=${Object.keys(snapshot.rates).length}/${coverage.dispositions.length};`,
    `complete=${coverage.complete};`,
    `absent=${absent.length > 0 ? absent.join(',') : 'none'};`,
    `derived=${derived.length > 0 ? derived.join(',') : 'none'};`,
    `source_sha256=${coverage.source.sha256}`,
  ].join(' ')
}

function parseJson(bytes, label) {
  try {
    return JSON.parse(bytes.toString('utf8'))
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error.message}`)
  }
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

function ensure(condition, message) {
  if (!condition) {
    throw new Error(message)
  }
}

module.exports = {
  buildRecoverySnapshot,
  loadRequiredCodes,
  main,
  parseArgs,
  writeSnapshotsAtomically,
}

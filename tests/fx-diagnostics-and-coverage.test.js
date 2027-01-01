'use strict'

const assert = require('node:assert/strict')
const test = require('node:test')

const {
  ALLOWED_DERIVATIONS,
  snapshotCurrencyCodes,
  validateSnapshotCoverage,
  withheldCodes,
} = require('../scripts/lib/snapshot-coverage.js')

const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)

function makeRecoverySnapshot(overrides = {}) {
  const base = {
    date: '2026-05-10',
    base: 'eur',
    rates: {
      aud: 1.65,
      dkk: 7.46,
      eur: 1,
      fok: 7.46,
      usd: 1.08,
    },
    coverage: {
      complete: false,
      dispositions: [
        { action: 'include', code: 'aud', reason: 'present in dated source' },
        { action: 'include', code: 'dkk', reason: 'present in dated source' },
        { action: 'include', code: 'eur', reason: 'base currency' },
        { action: 'derive', code: 'fok', reason: 'pegged 1:1 to dkk', sourceCode: 'dkk' },
        { action: 'include', code: 'usd', reason: 'present in dated source' },
        { action: 'withhold', code: 'zwg', reason: 'absent from dated source' },
      ],
      planSha256: SHA_A,
      source: {
        base: 'eur',
        date: '2026-05-10',
        retrievedAt: '2026-05-11T00:00:00Z',
        sha256: SHA_B,
        url: 'https://cdn.example.test/fx/2026-05-10/eur.json',
      },
    },
  }
  return { ...base, ...overrides }
}

test('fx-diagnostics: stale quoteResolvedLagDays counts as a mismatch even when resolutionKind is exact', async () => {
  const {
    buildFxCoverageReport,
    computeMismatchCount,
    computeQuoteMismatchCount,
    summarizeFxCoverageReport,
  } = await import('../worker/src/fx-diagnostics.mjs')

  const staleExactQuote = {
    from: 'EUR',
    to: 'USD',
    requestedDate: '2026-11-11',
    resolvedDate: '2026-11-09',
    rate: 1.08,
    resolutionKind: 'exact',
    warning: null,
  }
  const staleFreshness = {
    quoteResolvedLagDays: 2,
    archiveLatestLagDays: 0,
    staleAgainstAnchor: true,
  }
  const cleanHistory = {
    coverage: {
      missingDayCount: 0,
      archiveGapCount: 0,
      archiveLatestDate: '2026-11-11',
      absentDates: [],
    },
  }

  assert.equal(computeQuoteMismatchCount(staleExactQuote, staleFreshness), 1)
  assert.equal(computeMismatchCount(staleExactQuote, cleanHistory, staleFreshness), 1)

  // Non-exact fallback with lag > 0 still counts once (no double counting).
  const fallbackQuote = { ...staleExactQuote, resolutionKind: 'prior_day_fallback' }
  assert.equal(computeQuoteMismatchCount(fallbackQuote, staleFreshness), 1)
  assert.equal(computeMismatchCount(fallbackQuote, cleanHistory, staleFreshness), 1)

  // End-to-end healthy report via compact fetchImpl stays clean with 0 mismatches.
  const report = await buildFxCoverageReport({
    from: 'EUR',
    to: 'USD',
    days: 2,
    anchorDate: '2026-11-11',
    baseUrl: 'https://assets.example',
    fetchImpl: async (url) => {
      if (String(url).endsWith('/archive-manifest.json')) {
        return Response.json({
          earliestDate: '2026-11-10',
          latestDate: '2026-11-11',
          availableDates: ['2026-11-10', '2026-11-11'],
          gapCount: 0,
          supportedCurrencies: ['eur', 'usd'],
        })
      }
      if (String(url).endsWith('/archive-years/2026.json')) {
        return Response.json({
          year: '2026',
          base: 'eur',
          snapshots: [
            { date: '2026-11-10', base: 'eur', rates: { eur: 1, usd: 1.08 } },
            { date: '2026-11-11', base: 'eur', rates: { eur: 1, usd: 1.09 } },
          ],
        })
      }
      throw new Error(`unexpected ${url}`)
    },
  })
  assert.equal(report.quoteMismatchCount, 0)
  assert.equal(report.mismatchCount, 0)
  assert.deepEqual(report.signals, [])
  assert.match(summarizeFxCoverageReport(report), /signals=none/)
})

test('snapshot-coverage: accepts valid recovery snapshots and exposes withheld/currency helpers', () => {
  const incomplete = makeRecoverySnapshot()
  const validated = validateSnapshotCoverage(incomplete)
  assert.equal(validated.complete, false)
  assert.deepEqual(withheldCodes(validated), ['zwg'])
  assert.deepEqual(snapshotCurrencyCodes(incomplete), ['aud', 'dkk', 'eur', 'fok', 'usd', 'zwg'])
  assert.deepEqual(ALLOWED_DERIVATIONS, { fok: 'dkk', kid: 'aud' })

  const complete = makeRecoverySnapshot({
    rates: { aud: 1.65, eur: 1, kid: 1.65, usd: 1.08 },
    coverage: {
      complete: true,
      dispositions: [
        { action: 'include', code: 'aud', reason: 'present in dated source' },
        { action: 'include', code: 'eur', reason: 'base currency' },
        { action: 'derive', code: 'kid', reason: 'pegged 1:1 to aud', sourceCode: 'aud' },
        { action: 'include', code: 'usd', reason: 'present in dated source' },
      ],
      planSha256: SHA_A,
      source: {
        base: 'eur',
        date: '2026-05-10',
        retrievedAt: '2026-05-11T00:00:00+00:00',
        sha256: SHA_B,
        url: 'https://cdn.example.test/fx/2026-05-10/eur.json',
      },
    },
  })
  assert.equal(validateSnapshotCoverage(complete).complete, true)
  assert.deepEqual(withheldCodes(complete.coverage), [])
})

test('snapshot-coverage: rejects malformed dates, invalid derivations, withheld conflicts, and unsafe source URLs', () => {
  assert.throws(() => validateSnapshotCoverage(null), /JSON object/)
  assert.throws(
    () => validateSnapshotCoverage(makeRecoverySnapshot({ date: '2026-02-30' })),
    /invalid date/
  )
  assert.throws(
    () => validateSnapshotCoverage(makeRecoverySnapshot({ base: 'usd' })),
    /base must be eur/
  )

  const eurWithheld = makeRecoverySnapshot()
  delete eurWithheld.rates.eur
  eurWithheld.coverage.dispositions = eurWithheld.coverage.dispositions.map((d) =>
    d.code === 'eur' ? { action: 'withhold', code: 'eur', reason: 'missing' } : d
  )
  assert.throws(() => validateSnapshotCoverage(eurWithheld), /eur is the base and cannot be withheld/)

  const withheldHasRate = makeRecoverySnapshot()
  withheldHasRate.rates.zwg = 14.2
  assert.throws(() => validateSnapshotCoverage(withheldHasRate), /withheld zwg also has a rate/)

  const badComplete = makeRecoverySnapshot()
  badComplete.coverage.complete = true
  assert.throws(() => validateSnapshotCoverage(badComplete), /complete must be false/)

  const badDerivation = makeRecoverySnapshot()
  badDerivation.rates.cad = 1.48
  badDerivation.coverage.dispositions.splice(1, 0, {
    action: 'derive',
    code: 'cad',
    reason: 'not allowed',
    sourceCode: 'usd',
  })
  assert.throws(() => validateSnapshotCoverage(badDerivation), /is not allowlisted/)

  const mismatchedDerivation = makeRecoverySnapshot()
  mismatchedDerivation.rates.fok = 7.5
  assert.throws(
    () => validateSnapshotCoverage(mismatchedDerivation),
    /derived fok must equal its dkk anchor rate/
  )

  const badEurRate = makeRecoverySnapshot()
  badEurRate.rates.eur = 1.05
  assert.throws(() => validateSnapshotCoverage(badEurRate), /EUR self-rate must equal 1/)

  for (const badUrl of [
    'http://cdn.example.test/fx/2026-05-10/eur.json',
    'https://user:pass@cdn.example.test/fx/2026-05-10/eur.json',
    'https://cdn.example.test/fx/2026-05-10/eur.json trailing',
    'https://not a valid url 2026-05-10',
    'https://cdn.example.test/fx/latest/eur.json',
  ]) {
    const snap = makeRecoverySnapshot()
    snap.coverage.source.url = badUrl
    assert.throws(
      () => validateSnapshotCoverage(snap),
      /source url must be an https dated-source URL/,
      `expected rejection for URL: ${badUrl}`
    )
  }

  const badSha = makeRecoverySnapshot()
  badSha.coverage.source.sha256 = 'ABC'
  assert.throws(() => validateSnapshotCoverage(badSha), /64 lowercase hex/)

  const badTimestamp = makeRecoverySnapshot()
  badTimestamp.coverage.source.retrievedAt = '2026-02-30T00:00:00Z'
  assert.throws(() => validateSnapshotCoverage(badTimestamp), /valid timestamp/)

  const badReason = makeRecoverySnapshot()
  badReason.coverage.dispositions[0].reason = 'line1\nline2'
  assert.throws(() => validateSnapshotCoverage(badReason), /single-line reason/)
})

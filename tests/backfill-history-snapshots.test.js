const test = require('node:test')
const assert = require('node:assert/strict')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const {
  buildRecoverySnapshot,
  writeSnapshotsAtomically,
} = require('../scripts/backfill-history-snapshots.js')

test('backfill-history-snapshots: writeSnapshotsAtomically blocks path traversal and symlinked outputDir', () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'backfill-traversal-'))
  const outDir = path.join(baseDir, 'archive')
  fs.mkdirSync(outDir, { recursive: true })
  try {
    assert.throws(
      () => writeSnapshotsAtomically({
        snapshots: [{ date: '/../escaped', base: 'eur', rates: { eur: 1 } }],
        outputDir: outDir,
      }),
      /valid yyyy-mm-dd date|escapes output directory/i
    )
    assert.equal(fs.existsSync(path.join(baseDir, 'escaped.json')), false)

    const outsideDir = path.join(baseDir, 'outside')
    fs.mkdirSync(outsideDir, { recursive: true })
    const symlinkOutDir = path.join(baseDir, 'symlink-archive')
    fs.symlinkSync(outsideDir, symlinkOutDir)

    assert.throws(
      () => writeSnapshotsAtomically({
        snapshots: [{ date: '2026-12-21', base: 'eur', rates: { eur: 1 } }],
        outputDir: symlinkOutDir,
      }),
      /symlink/i
    )
    assert.deepEqual(fs.readdirSync(outsideDir), [])
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

test('backfill-history-snapshots: buildRecoverySnapshot validates plan.source.file cleanly and builds valid snapshot', () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'backfill-plan-'))
  try {
    const sourceText = JSON.stringify({
      date: '2026-12-21',
      eur: { eur: 1, usd: 1.085, dkk: 7.45 },
    })
    const sourcePath = path.join(baseDir, 'source.json')
    fs.writeFileSync(sourcePath, sourceText, 'utf8')
    const sourceSha = crypto.createHash('sha256').update(sourceText).digest('hex')

    const badPlanPath = path.join(baseDir, 'bad-plan.json')
    fs.writeFileSync(badPlanPath, JSON.stringify({
      date: '2026-12-21',
      base: 'eur',
      source: {
        file: null,
        retrievedAt: '2026-12-21T12:00:00Z',
        sha256: sourceSha,
        url: 'https://cdn.example/2026-12-21.json',
      },
    }), 'utf8')

    assert.throws(
      () => buildRecoverySnapshot({
        planPath: badPlanPath,
        partial: false,
        requiredCodes: ['dkk', 'eur', 'usd'],
      }),
      /recovery plan source file must be a non-empty path/i
    )

    const goodPlanPath = path.join(baseDir, 'good-plan.json')
    fs.writeFileSync(goodPlanPath, JSON.stringify({
      date: '2026-12-21',
      base: 'eur',
      source: {
        file: 'source.json',
        retrievedAt: '2026-12-21T12:00:00Z',
        sha256: sourceSha,
        url: 'https://cdn.example/2026-12-21.json',
      },
    }), 'utf8')

    const snap = buildRecoverySnapshot({
      planPath: goodPlanPath,
      partial: false,
      requiredCodes: ['dkk', 'eur', 'fok', 'usd'],
    })
    assert.equal(snap.date, '2026-12-21')
    assert.equal(snap.rates.fok, 7.45)
    assert.equal(snap.coverage.complete, true)

    const outDir = path.join(baseDir, 'out')
    writeSnapshotsAtomically({ snapshots: [snap], outputDir: outDir })
    assert.equal(fs.existsSync(path.join(outDir, '2026-12-21.json')), true)
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

test('fx-migrate-to-r2: createDirectoryR2Store blocks path traversal outside outDir', async () => {
  const { createDirectoryR2Store } = await import('../scripts/fx-migrate-to-r2.mjs')

  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-migrate-traversal-'))
  const outDir = path.join(baseDir, 'out')
  fs.mkdirSync(outDir, { recursive: true })
  try {
    const store = createDirectoryR2Store(outDir)
    const digest = 'a'.repeat(64)

    await assert.rejects(
      () => store.putYear('../../escaped', '{}', digest),
      /Invalid R2 output key|escapes output directory/i
    )
    assert.equal(fs.existsSync(path.join(baseDir, 'escaped.json')), false)

    await assert.rejects(
      () => store.putYearImmutable('../../escaped-imm', '{}', digest),
      /Invalid R2 output key|escapes output directory/i
    )
    assert.equal(fs.existsSync(path.join(baseDir, `escaped-imm.${digest.slice(0, 16)}.json`)), false)
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

test('fx-migrate-to-r2: createDirectoryR2Store blocks symlinked subdirectories and target files', async () => {
  const { createDirectoryR2Store } = await import('../scripts/fx-migrate-to-r2.mjs')

  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-migrate-symlink-'))
  const outDir = path.join(baseDir, 'out')
  const outsideDir = path.join(baseDir, 'outside')
  fs.mkdirSync(outDir, { recursive: true })
  fs.mkdirSync(outsideDir, { recursive: true })
  fs.symlinkSync(outsideDir, path.join(outDir, 'archive-years'))

  try {
    const store = createDirectoryR2Store(outDir)
    await assert.rejects(
      () => store.putYear('2026', '{"year":"2026"}', 'b'.repeat(64)),
      /symlink|escapes output directory/i
    )
    assert.deepEqual(fs.readdirSync(outsideDir), [])
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

test('fx-migrate-to-r2: createDirectoryR2Store writes valid keys atomically in order without leftover temp files', async () => {
  const { createDirectoryR2Store } = await import('../scripts/fx-migrate-to-r2.mjs')

  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-migrate-valid-'))
  const outDir = path.join(baseDir, 'out')
  try {
    const store = createDirectoryR2Store(outDir)
    const digest = 'c'.repeat(64)
    await store.putSnapshotImmutable('2026-12-21', '{"date":"2026-12-21","base":"eur","rates":{"eur":1}}', digest)
    await store.putYear('2026', '{"year":"2026","base":"eur","snapshots":[]}', digest)
    await store.putLatest('{"date":"2026-12-21","base":"eur","rates":{"eur":1}}', digest)

    assert.deepEqual(store.writeOrder, [
      'snapshots/2026-12-21.json',
      'archive-years/2026.json',
      'latest.json',
    ])
    assert.equal(fs.readFileSync(path.join(outDir, 'latest.json'), 'utf8'), '{"date":"2026-12-21","base":"eur","rates":{"eur":1}}')

    const entries = fs.readdirSync(outDir, { recursive: true })
    assert.equal(entries.some((name) => String(name).includes('.tmp-')), false)
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true })
  }
})

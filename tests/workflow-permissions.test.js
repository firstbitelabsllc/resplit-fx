const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { parse } = require('yaml')

const dir = path.join(__dirname, '..', '.github', 'workflows')

for (const file of fs.readdirSync(dir).filter(name => /\.ya?ml$/.test(name))) {
  const workflow = parse(fs.readFileSync(path.join(dir, file), 'utf8'))
  const jobs = Object.values(workflow.jobs)
  const steps = jobs.flatMap(job => job.steps ?? [])

  test(`${file} runs with a read-only token`, () => {
    assert.deepEqual(workflow.permissions, { contents: 'read' })
    for (const job of jobs) assert.equal(job.permissions, undefined)
  })

  test(`${file} pins every action to a commit and never leaves the token on disk`, () => {
    for (const step of steps.filter(step => step.uses)) {
      assert.match(step.uses, /@[0-9a-f]{40}$/)
      if (step.uses.startsWith('actions/checkout@')) {
        assert.equal(step.with?.['persist-credentials'], false, step.uses)
      }
    }
  })

  test(`${file} installs npm packages without running their scripts`, () => {
    for (const { run = '' } of steps) {
      for (const line of run.split('\n').filter(line => /\bnpm (ci|install)\b/.test(line))) {
        assert.match(line, /--ignore-scripts\b/)
      }
    }
  })
}

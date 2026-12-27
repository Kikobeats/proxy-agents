'use strict'

const { default: test } = require('ava')
const { execFileSync } = require('node:child_process')
const {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} = require('node:fs')
const { tmpdir } = require('node:os')
const { delimiter, join } = require('node:path')

const { scripts } = require('../package.json')

const workflow = readFileSync(
  join(__dirname, '../.github/workflows/main.yml'),
  'utf8'
)

const jobOf = name =>
  workflow.split(/\n {2}(?=\S+:\n)/).find(block => block.startsWith(`${name}:`))

const runOf = (job, step) => {
  const [, script] = jobOf(job).match(
    new RegExp(`- name: ${step}\\n[\\s\\S]*?run: \\|\\n((?: {10}.*(?:\\n|$))+)`)
  )
  return script
}

const conditionOf = job => {
  const [, block, inline] = jobOf(job).match(
    /\n {4}if: (?:\|\n((?: {6}.*\n)+)|"\$\{\{(.*)\}\}")/
  )
  return (block || inline)
    .replaceAll('github.event.head_commit.message', 'message')
    .replaceAll('!=', '!==')
}

const runsFor = (job, message) => {
  const startsWith = (value, prefix) =>
    value.toLowerCase().startsWith(prefix.toLowerCase())
  // eslint-disable-next-line no-new-func
  return new Function('message', 'startsWith', `return ${conditionOf(job)}`)(
    message,
    startsWith
  )
}

const sandbox = t => {
  const root = mkdtempSync(join(tmpdir(), 'release-'))
  t.teardown(() => rmSync(root, { recursive: true, force: true }))

  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'bot',
    GIT_AUTHOR_EMAIL: 'bot@example.com',
    GIT_COMMITTER_NAME: 'bot',
    GIT_COMMITTER_EMAIL: 'bot@example.com',
    PATH: `${root}${delimiter}${process.env.PATH}`
  }

  const sh = (cwd, script) =>
    execFileSync('bash', ['-eo', 'pipefail', '-c', script], {
      cwd: join(root, cwd),
      env,
      stdio: 'pipe'
    }).toString()

  const commit = (cwd, message, file = 'file') =>
    sh(
      cwd,
      `echo ${file} >> ${file} && git add ${file} && git commit -qm '${message}'`
    )

  sh(
    '.',
    'git init -q --bare -b master origin && git clone -q origin job 2>/dev/null'
  )
  commit('job', 'feat: first')
  sh('job', 'git push -q origin HEAD:master')
  sh('.', 'git clone -q origin other')

  const mergeElsewhere = () => {
    commit('other', 'fix: merged meanwhile', 'other')
    sh('other', 'git push -q origin HEAD:master')
  }

  const published = () =>
    sh('origin', 'git log --format=%s master').trim().split('\n')

  return { root, sh, commit, mergeElsewhere, published }
}

test('the release job is skipped only for release, docs and ci commits', t => {
  t.false(runsFor('release', 'chore(release): 1.1.0'))
  t.false(runsFor('release', 'docs: readme'))
  t.false(runsFor('release', 'ci: workflow'))
  t.true(runsFor('release', 'feat: option'))
  t.true(runsFor('release', 'chore: deps'))
})

test('the contributors job is skipped only for its own commit', t => {
  t.false(runsFor('contributors', 'build: contributors'))
  t.true(runsFor('contributors', 'build: bundle'))
})

test('the release job fetches the history and tags the next version is computed from', t => {
  t.regex(
    jobOf('release'),
    /uses: actions\/checkout@v\d+\n {8}with:\n {10}fetch-depth: 0\n/
  )
})

test('the release step does not publish on top of a release commit', t => {
  const { root, sh, commit } = sandbox(t)
  writeFileSync(join(root, 'pnpm'), '#!/bin/sh\ntouch published\n')
  chmodSync(join(root, 'pnpm'), 0o755)

  commit('job', 'chore(release): 1.1.0')
  sh('job', runOf('release', 'Release'))
  t.false(existsSync(join(root, 'job/published')))

  commit('job', 'fix: newer')
  sh('job', runOf('release', 'Release'))
  t.true(existsSync(join(root, 'job/published')))
})

test('contributors are pushed when master moved during the job', t => {
  const { sh, commit, mergeElsewhere, published } = sandbox(t)
  commit('job', 'build: contributors', 'contributors')
  mergeElsewhere()

  sh('job', runOf('contributors', 'Push changes'))

  t.deepEqual(published(), [
    'build: contributors',
    'fix: merged meanwhile',
    'feat: first'
  ])
})

test('a job with no new contributors passes when master moved', t => {
  const { sh, mergeElsewhere, published } = sandbox(t)
  mergeElsewhere()

  sh('job', runOf('contributors', 'Push changes'))

  t.deepEqual(published(), ['fix: merged meanwhile', 'feat: first'])
})

test('a rejected release push leaves no tag behind', t => {
  const { sh, commit, mergeElsewhere } = sandbox(t)
  commit('job', 'chore(release): 1.1.0', 'version')
  sh('job', 'git tag -a v1.1.0 -m v1.1.0')
  mergeElsewhere()

  t.throws(() => sh('job', scripts['release:tags']))
  t.is(sh('origin', 'git tag'), '')
})

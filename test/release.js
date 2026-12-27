'use strict'

const { default: test } = require('ava')
const { execFileSync } = require('node:child_process')
const {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} = require('node:fs')
const { tmpdir } = require('node:os')
const { delimiter, join } = require('node:path')
const { runInNewContext } = require('node:vm')

const { devDependencies, scripts } = require('../package.json')

const FOUND = 0
const NOT_FOUND = 1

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
  return runInNewContext(conditionOf(job), { message, startsWith })
}

const sandbox = t => {
  const root = mkdtempSync(join(tmpdir(), 'release-'))
  t.teardown(() => rmSync(root, { recursive: true, force: true }))

  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_'))
  )

  const env = {
    ...inherited,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'bot',
    GIT_AUTHOR_EMAIL: 'bot@example.com',
    GIT_COMMITTER_NAME: 'bot',
    GIT_COMMITTER_EMAIL: 'bot@example.com',
    PATH: `${root}${delimiter}${process.env.PATH}`
  }

  const sh = (cwd, script) =>
    execFileSync('bash', ['-e', '-c', script], {
      cwd: join(root, cwd),
      env,
      stdio: 'pipe'
    }).toString()

  const commit = (cwd, message, file = 'file') =>
    sh(
      cwd,
      `echo ${file} >> ${file} && git add ${file} && git commit -qm '${message}'`
    )

  sh('.', 'git init -q --bare -b master origin && git clone -q origin job')
  commit('job', 'feat: first')
  sh('job', 'git push -q origin HEAD:master')
  sh('.', 'git clone -q origin other')

  const mergeElsewhere = () => {
    commit('other', 'fix: merged meanwhile', 'other')
    sh('other', 'git push -q origin HEAD:master')
  }

  const published = () =>
    sh('origin', 'git log --format=%s master').trim().split('\n')

  const stub = (name, body) =>
    writeFileSync(join(root, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })

  return { root, sh, commit, stub, mergeElsewhere, published }
}

test('the sandbox ignores the repository a git hook points at', t => {
  const { GIT_DIR } = process.env
  process.env.GIT_DIR = 'elsewhere'
  try {
    const { sh } = sandbox(t)
    t.is(sh('job', 'git rev-parse --git-dir'), '.git\n')
  } finally {
    if (GIT_DIR === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = GIT_DIR
  }
})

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

const releaseStep = (t, { npmView, githubRelease = FOUND }) => {
  const { root, sh, commit, stub } = sandbox(t)
  stub(
    'pnpm',
    `echo "$@" >> pnpm.log\n[ "$1" != release:tag ] || ${scripts['release:tag']}`
  )
  stub('gh', `[ "$*" = 'release view v1.1.0' ] && exit ${githubRelease}`)
  stub('npm', `[ "$*" = 'view pkg@1.1.0 version' ] && exit ${npmView}`)
  writeFileSync(
    join(root, 'job/package.json'),
    '{ "name": "pkg", "version": "1.1.0" }'
  )

  const run = message => {
    commit('job', message)
    sh('job', runOf('release', 'Release'))
    const log = join(root, 'job/pnpm.log')
    return existsSync(log) ? readFileSync(log, 'utf8') : ''
  }

  const taggedSubject = () => sh('origin', 'git log -1 --format=%s v1.1.0')

  return Object.assign(run, { sh, taggedSubject })
}

test('the release step releases a commit that is not a release', t => {
  t.is(releaseStep(t, { npmView: FOUND })('fix: newer'), 'release\n')
})

test('the release step does not publish a published release again', t => {
  const step = releaseStep(t, { npmView: FOUND })
  t.is(step('chore(release): 1.1.0'), 'release:tag\n')
})

test('the release step does nothing for a complete release', t => {
  const step = releaseStep(t, { npmView: FOUND })
  step.sh('job', 'git tag -a v1.1.0 -m v1.1.0')
  t.is(step('chore(release): 1.1.0'), '')
})

test('the release step completes a release that was published by hand', t => {
  const step = releaseStep(t, { npmView: FOUND, githubRelease: NOT_FOUND })
  t.is(
    step('chore(release): 1.1.0'),
    'release:tag\nrelease:github --tagName=v1.1.0\n'
  )
  t.is(step.taggedSubject(), 'chore(release): 1.1.0\n')
})

test('the release step publishes a release that never reached npm', t => {
  const step = releaseStep(t, { npmView: NOT_FOUND })
  t.is(step('chore(release): 1.1.0'), 'release:tag\nrelease:publish\n')
})

test('the release step pushes the tag on the release commit', t => {
  const step = releaseStep(t, { npmView: NOT_FOUND })
  step('chore(release): 1.1.0')
  t.is(step.taggedSubject(), 'chore(release): 1.1.0\n')
})

test('the release step keeps the tag a failed run already made', t => {
  const step = releaseStep(t, { npmView: NOT_FOUND })
  step.sh('job', 'git tag -a v1.1.0 -m v1.1.0')
  t.is(step('chore(release): 1.1.0'), 'release:publish\n')
  t.is(step.taggedSubject(), 'feat: first\n')
})

test('the release step creates the GitHub release a failed run left out', t => {
  const step = releaseStep(t, { npmView: NOT_FOUND, githubRelease: NOT_FOUND })
  t.is(
    step('chore(release): 1.1.0'),
    'release:tag\nrelease:github --tagName=v1.1.0\nrelease:publish\n'
  )
})

const publish = (t, { ciPublish }) => {
  const { root, sh, stub } = sandbox(t)
  stub('ci-publish', `echo ci-publish >> ../publish.log && exit ${ciPublish}`)
  stub('pnpm', 'echo pnpm "$@" >> ../publish.log')
  sh('job', scripts['release:publish'])
  return readFileSync(join(root, 'publish.log'), 'utf8')
}

test('a publish that works is not repeated', t => {
  t.is(publish(t, { ciPublish: 0 }), 'ci-publish\n')
})

test('a failed ci-publish falls back to pnpm publish', t => {
  t.is(
    publish(t, { ciPublish: 1 }),
    'ci-publish\npnpm publish --access=public\n'
  )
})

test('a new release is published the same way as a recovered one', t => {
  t.true(scripts.postrelease.endsWith('&& pnpm release:publish'))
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

test('a half finished contributors step does not block the push', t => {
  const { root, sh, mergeElsewhere, published } = sandbox(t)
  writeFileSync(join(root, 'job/file'), 'left behind by finepack')
  mergeElsewhere()

  sh('job', runOf('contributors', 'Push changes'))

  t.deepEqual(published(), ['fix: merged meanwhile', 'feat: first'])
})

test('a job with no new contributors passes when master moved', t => {
  const { sh, mergeElsewhere, published } = sandbox(t)
  mergeElsewhere()

  sh('job', runOf('contributors', 'Push changes'))

  t.deepEqual(published(), ['fix: merged meanwhile', 'feat: first'])
})

test('the changelog preset is a declared dependency', t => {
  const [, preset] = scripts['release:changelog'].match(/-p (\S+)/)

  t.truthy(devDependencies[`conventional-changelog-${preset}`])
})

test('a rejected release push leaves no tag behind', t => {
  const { sh, commit, mergeElsewhere } = sandbox(t)
  commit('job', 'chore(release): 1.1.0', 'version')
  sh('job', 'git tag -a v1.1.0 -m v1.1.0')
  mergeElsewhere()

  t.throws(() => sh('job', scripts['release:tags']))
  t.is(sh('origin', 'git tag'), '')
})

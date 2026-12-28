import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { buildSubject, changedSince } from '../src/request.ts'
import { workspace } from './cli.ts'

const spec = { title: 'Deploy', body: '', show: [], pin: [], command: ['true'], git: true, choices: [] }
const home = process.cwd()
let ws: ReturnType<typeof workspace>
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'protocol.file.allow=always', ...args], { cwd, stdio: 'pipe' }).toString().trim()
const repo = (dir: string) => { mkdirSync(dir); git(dir, 'init', '-q'); writeFileSync(join(dir, 'a'), '1'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'one'); return dir }

beforeEach(() => { ws = workspace(); process.chdir(repo(join(ws.dir, 'r'))) })
afterEach(() => { process.chdir(home); ws.clean() })

test('--git notices a new commit, an edit, and an untracked file that appears, changes or becomes executable', () => {
  const clean = buildSubject(spec)
  assert.equal(clean.git!.commit, git('.', 'rev-parse', 'HEAD'))
  assert.equal(clean.git!.dirty, null)
  assert.equal(changedSince(clean, spec), null)
  writeFileSync('a', '2')
  assert.match(changedSince(clean, spec)!, /Uncommitted changes/)
  const edited = buildSubject(spec)
  assert.equal(changedSince(edited, spec), null)
  writeFileSync('new', 'x')
  assert.match(changedSince(edited, spec)!, /Uncommitted changes/)
  const added = buildSubject(spec)
  writeFileSync('new', 'y')
  assert.match(changedSince(added, spec)!, /Uncommitted changes/)
  writeFileSync('new', 'x')
  assert.equal(changedSince(added, spec), null)
  chmodSync('new', 0o755)
  assert.match(changedSince(added, spec)!, /Uncommitted changes/)
  git('.', 'add', '.'); git('.', 'commit', '-qm', 'two')
  assert.match(changedSince(clean, spec)!, /HEAD moved from [0-9a-f]{12} to [0-9a-f]{12}/)
})

test('--git covers the whole repository from a folder inside it', () => {
  mkdirSync('sub'); process.chdir('sub')
  const before = buildSubject(spec)
  writeFileSync('../new', 'x')
  assert.match(changedSince(before, spec)!, /Uncommitted changes/)
})

test('--git notices an untracked link that points somewhere else', () => {
  mkdirSync(join(ws.dir, 'one')); mkdirSync(join(ws.dir, 'two'))
  symlinkSync(join(ws.dir, 'one'), 'release')
  const before = buildSubject(spec)
  unlinkSync('release'); symlinkSync(join(ws.dir, 'two'), 'release')
  assert.match(changedSince(before, spec)!, /Uncommitted changes/)
})

test('--git refuses what it cannot cover, before anyone is asked', () => {
  repo('nested')
  assert.throws(() => buildSubject(spec), /nested\/ is a separate Git repository/)
  rmSync('nested', { recursive: true })
  git('.', 'submodule', 'add', '-q', repo(join(ws.dir, 'lib')), 'lib'); git('.', 'commit', '-qm', 'lib')
  assert.equal(buildSubject(spec).git!.dirty, null)
  writeFileSync('lib/a', '2')
  assert.throws(() => buildSubject(spec), /submodule has uncommitted changes/)
})

test('--git explains a folder that is not a repository', () => {
  process.chdir(ws.dir)
  assert.throws(() => buildSubject(spec), /needs a Git repository/)
})

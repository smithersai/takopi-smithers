// Relay without a chat, on a real pseudo-terminal from script(1).
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { cli, workspace } from './cli.ts'

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`

/** Types `keys` once `prompt` is on the screen and returns the exit code the shell would see. */
async function at(dir: string, args: string[], prompt: RegExp, keys: string): Promise<{ code: number | null; screen: string }> {
  const command = [process.execPath, cli, ...args].map(quote).join(' ')
  const argv = process.platform === 'darwin' ? ['-q', '/dev/null', 'sh', '-c', command] : ['-qec', command, '/dev/null']
  const child = spawn('script', argv, { cwd: dir, env: { PATH: process.env.PATH!, HOME: dir, TERM: 'dumb' }, stdio: ['pipe', 'pipe', 'pipe'] })
  let screen = '', typed = false
  child.stdout.on('data', d => {
    screen += d
    if (!typed && prompt.test(screen)) { typed = true; child.stdin.write(keys) }
  })
  const code = await new Promise<number | null>(done => child.on('close', done))
  return { code, screen }
}

const box = async (body: (dir: string) => Promise<void>) => { const w = workspace(); try { await body(w.dir) } finally { w.clean() } }

test('yes at the terminal runs the command', () => box(async dir => {
  const r = await at(dir, ['run', 'Say hello', '--', 'sh', '-c', 'echo hello > ran'], /yes or no/, 'yes\r')
  assert.equal(r.code, 0, r.screen)
  assert.ok(existsSync(join(dir, 'ran')))
}))

test('no at the terminal runs nothing', () => box(async dir => {
  const r = await at(dir, ['run', 'Say hello', '--', 'sh', '-c', 'echo hello > ran'], /yes or no/, 'no\r')
  assert.equal(r.code, 10, r.screen)
  assert.ok(!existsSync(join(dir, 'ran')))
}))

for (const [name, key] of [['Ctrl-C', '\x03'], ['Ctrl-D', '\x04']] as const) {
  test(`${name} at the terminal never reads as approval`, () => box(async dir => {
    const r = await at(dir, ['ask', 'Deploy?'], /yes or no/, key)
    assert.equal(r.code, 130, r.screen)
    assert.match(r.screen, /stopped waiting\. The request is closed and nothing ran/)
  }))
}

test('a choice at the terminal is printed', () => box(async dir => {
  const r = await at(dir, ['ask', 'Which region?', '--choice', 'us-east-1', '--choice', 'eu-west-1'], /none:/, '2\r')
  assert.equal(r.code, 0, r.screen)
  assert.match(r.screen, /\neu-west-1\r?\n/)
}))

test('both Slack tokens can be pasted at once, and each is checked', () => box(async dir => {
  const r = await at(dir, ['init', '--slack'], /xoxb-…\)/, 'xoxb-1\rnot-a-token\r')
  assert.equal(r.code, 2, r.screen)
  assert.match(r.screen, /Those tokens are not the right kind/)
}))

test('Ctrl-C during init says that nothing was saved', () => box(async dir => {
  const r = await at(dir, ['init', '--slack'], /xoxb-…\)/, '\x03')
  assert.equal(r.code, 2, r.screen)
  assert.match(r.screen, /Setup stopped before it had an answer\. Nothing was saved\./)
}))

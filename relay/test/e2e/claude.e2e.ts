// The real Claude Code client, the settings Relay prints, and stand-ins for the model and for Telegram.
// npm run e2e:claude   (needs `claude` on PATH; uses a fake key and never reaches Anthropic)
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { settings } from '../../src/claude.ts'
import { cli, workspace } from '../cli.ts'
import { FakeTelegram, TOKEN, until, type Sent } from '../fake-telegram.ts'

const ws = workspace()
let bot: FakeTelegram
let model: Server
let url = ''
let command = ''
const results: string[] = []

/** Asks for one Bash call, then finishes once it has the result. */
function answer(body: any): any[] {
  const last = body.messages?.at(-1)?.content
  const result = Array.isArray(last) ? last.find((b: any) => b.type === 'tool_result') : null
  if (result) results.push(JSON.stringify(result.content))
  const wantsTool = !result && body.tools?.some((t: any) => t.name === 'Bash')
  const block = wantsTool ? { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} } : { type: 'text', text: '' }
  const delta = wantsTool ? { type: 'input_json_delta', partial_json: JSON.stringify({ command, description: 'Create a file' }) } : { type: 'text_delta', text: 'Done.' }
  return [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: 'content_block_start', index: 0, content_block: block }, { type: 'content_block_delta', index: 0, delta }, { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: wantsTool ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }, { type: 'message_stop' },
  ]
}

before(async () => {
  bot = await new FakeTelegram().start()
  model = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    if (!req.url!.startsWith('/v1/messages') || req.url!.includes('count_tokens')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"input_tokens":1}') }
    const events = answer(JSON.parse(Buffer.concat(chunks).toString()))
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`)
    res.end()
  })
  await new Promise<void>(done => model.listen(0, '127.0.0.1', done))
  url = `http://127.0.0.1:${(model.address() as AddressInfo).port}`
  mkdirSync(join(ws.dir, 'bin')); mkdirSync(join(ws.dir, 'project'))
  writeFileSync(join(ws.dir, 'bin', 'workroom-relay'), `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, { mode: 0o755 })
  writeFileSync(join(ws.dir, 'settings.json'), settings)
})
after(async () => { await bot.stop(); model.closeAllConnections(); model.close(); ws.clean() })

/** Matches a rule in the printed settings. There is no repository to push, so git only writes its error to the file. */
const push = (file: string) => `git push origin main 2> ${file}`

const env = () => ({
  PATH: `${join(ws.dir, 'bin')}:${process.env.PATH}`, HOME: ws.dir, ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'test-key', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', TERM: 'xterm-256color',
  WORKROOM_RELAY_HOME: join(ws.dir, 'state'), WORKROOM_RELAY_TELEGRAM_API: bot.url, WORKROOM_RELAY_TELEGRAM_TOKEN: TOKEN, WORKROOM_RELAY_TELEGRAM_CHAT: '777', WORKROOM_RELAY_APPROVERS: 'telegram:42',
})

async function ask(file: string, button: RegExp): Promise<string> {
  command = push(file)
  const child = spawn('claude', ['-p', 'Create the file', '--settings', join(ws.dir, 'settings.json')], {
    cwd: join(ws.dir, 'project'), stdio: ['ignore', 'pipe', 'pipe'],
    env: env(),
  })
  let out = ''
  child.stdout.on('data', d => { out += d }); child.stderr.on('data', d => { out += d })
  const done = new Promise(finish => child.on('close', finish))
  const card = await bot.card(new RegExp(file), 45_000).catch(e => { child.kill(); throw new Error(`${e.message}\n${out}`) })
  assert.ok(card.text.includes(command))
  assert.ok(!existsSync(join(ws.dir, 'project', file)), 'nothing may run before the tap')
  bot.tap(card, button)
  await done
  console.log(card.text)
  return out
}

test('Claude Code runs a command only after the tap', { timeout: 60_000 }, async () => {
  await ask('approved.txt', /^Approve/)
  assert.ok(existsSync(join(ws.dir, 'project', 'approved.txt')))
})

test('Claude Code does not run a denied command and is told why', { timeout: 60_000 }, async () => {
  await ask('denied.txt', /Deny/)
  assert.ok(!existsSync(join(ws.dir, 'project', 'denied.txt')))
  assert.match(results.at(-1)!, /Ada denied this in chat/)
})

/** The full-screen client on a pseudo-terminal, past its first-run questions. */
async function interactive(file: string, act: (card: Sent, type: (keys: string) => void, screen: () => string) => Promise<void>): Promise<void> {
  command = push(file)
  const project = join(ws.dir, 'project')
  writeFileSync(join(ws.dir, '.claude.json'), JSON.stringify({
    hasCompletedOnboarding: true, theme: 'dark', customApiKeyResponses: { approved: ['test-key'], rejected: [] },
    projects: { [project]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } },
  }))
  const line = `stty cols 120 rows 45; exec claude 'Create the file' --settings '${join(ws.dir, 'settings.json')}'`
  const child = spawn('script', process.platform === 'darwin' ? ['-q', '/dev/null', 'sh', '-c', line] : ['-qec', line, '/dev/null'], { cwd: project, env: env(), stdio: ['pipe', 'pipe', 'pipe'] })
  let raw = ''
  child.stdout.on('data', d => { raw += d })
  const screen = () => raw.replace(/\x1b\[(\d*)C/g, ' ').replace(/\x1b(?:\[[0-9;?>=]*[A-Za-z]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()][A-Z0-9]|[=>78])/g, '')
  try {
    const card = await bot.card(new RegExp(file), 45_000).catch(e => { throw new Error(`${e.message}\n${screen().slice(-3000)}`) })
    await act(card, keys => child.stdin.write(keys), screen)
  } finally { child.kill('SIGKILL') }
}
const made = (file: string) => existsSync(join(ws.dir, 'project', file))

test('while the card waits, the terminal asks too, and a tap answers both', { timeout: 60_000 }, () => interactive('tapped.txt', async (card, _, screen) => {
  await until(() => /Do you want to proceed|1\.\s*Yes/.test(screen()), 15_000, `the prompt in the terminal:\n${screen().slice(-3000)}`)
  assert.ok(!made('tapped.txt'))
  bot.tap(card, /^Approve/)
  await until(() => made('tapped.txt'), 15_000, `the command to run:\n${screen().slice(-3000)}`)
}))

test('an answer in the terminal closes the card', { timeout: 60_000 }, () => interactive('typed.txt', async (card, type, screen) => {
  await until(() => /Do you want to proceed|1\.\s*Yes/.test(screen()), 15_000, `the prompt in the terminal:\n${screen().slice(-3000)}`)
  await new Promise(done => setTimeout(done, 1000))
  type('1')
  await until(() => made('typed.txt'), 15_000, `the command to run:\n${screen().slice(-3000)}`)
  await until(() => !card.buttons.length, 15_000, `the card to close: ${card.text}`)
  console.log(card.text)
}))

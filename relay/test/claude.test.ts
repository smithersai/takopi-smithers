import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { describe, parseCall, settings, type Call } from '../src/claude.ts'
import { start, workspace, type Running } from './cli.ts'
import { FakeTelegram, TOKEN, until } from './fake-telegram.ts'

let bot: FakeTelegram
let ws: ReturnType<typeof workspace>
let env: Record<string, string>
let live: Running[]
beforeEach(async () => {
  bot = await new FakeTelegram().start(); ws = workspace(); live = []
  env = { WORKROOM_RELAY_HOME: join(ws.dir, 'state'), WORKROOM_RELAY_TELEGRAM_API: bot.url, WORKROOM_RELAY_TELEGRAM_TOKEN: TOKEN, WORKROOM_RELAY_TELEGRAM_CHAT: '777', WORKROOM_RELAY_APPROVERS: 'telegram:42' }
})
afterEach(async () => { for (const r of live) r.child.kill('SIGKILL'); await bot.stop(); ws.clean() })

const input = (tool_name: string, tool_input: any, hook_event_name = 'PermissionRequest') => JSON.stringify({ session_id: 's1', cwd: '/work/api', permission_mode: 'default', hook_event_name, tool_name, tool_input })
const hook = (stdin: string, ...args: string[]) => { const r = start(['claude', ...args], env, ws.dir, stdin); live.push(r); return r }
const call = (tool: string, i: any): Call => ({ session: 's1', transcript: '', cwd: '/work/api', tool, input: i })

test('an approval lets the call Claude is holding go ahead', async () => {
  const command = 'rm -rf ./cache && echo "done"\n# last line'
  const r = hook(input('Bash', { command, description: 'Clear the cache', run_in_background: true }))
  const card = await bot.card(/Claude wants to run a command/)
  assert.ok(card.text.includes(command))
  assert.match(card.text, /Claude says: Clear the cache/)
  assert.match(card.text, /run_in_background: true/)
  bot.tap(card, /Approve/)
  assert.equal(await r.done, 0)
  assert.deepEqual(JSON.parse(r.out()), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } }, 'returned input would be checked against the ask rules again')
  assert.match(card.text, /Claude has the answer/)
})

test('a denial reaches Claude with the reason', async () => {
  const r = hook(input('Bash', { command: 'git push --force' }))
  const card = await bot.card(/git push/)
  bot.replyTo(card, 'Open a pull request instead.')
  await until(() => /Note from/.test(card.text))
  bot.tap(card, /Deny/)
  await r.done
  assert.deepEqual(JSON.parse(r.out()).hookSpecificOutput.decision, { behavior: 'deny', message: 'Ada denied this in chat. Note: Open a pull request instead.' })
})

test('silence, an outage and a missing setup approve nothing and leave the terminal prompt alone', async () => {
  const late = hook(input('Bash', { command: 'a' }), '--expires', '1s')
  assert.equal(await late.done, 0)
  assert.equal(late.out(), '')
  env.WORKROOM_RELAY_TELEGRAM_TOKEN = '987654321:BBEwrongwrongwrongwrongwrongwrongwr'
  const refused = hook(input('Bash', { command: 'b' }))
  await refused.done
  assert.equal(refused.out(), '')
  for (const k of Object.keys(env)) if (k !== 'WORKROOM_RELAY_HOME') delete env[k]
  const none = hook(input('Bash', { command: 'c' }))
  await none.done
  assert.equal(none.out(), '')
  assert.match(none.err(), /workroom-relay init/)
})

test('--deny-on-expiry tells an unattended Claude to move on', async () => {
  const r = hook(input('Bash', { command: 'a' }), '--expires', '1s', '--deny-on-expiry')
  await r.done
  assert.match(JSON.parse(r.out()).hookSpecificOutput.decision.message, /Nobody answered within 1 s/)
})

test('parallel agents get a card each, and a tap answers only its own call', async () => {
  const a = hook(input('Bash', { command: 'echo alpha' })), b = hook(input('Bash', { command: 'echo beta' }))
  const alpha = await bot.card(/echo alpha/), beta = await bot.card(/echo beta/)
  bot.tap(beta, /Deny/)
  await b.done
  assert.match(b.out(), /"deny"/)
  assert.match(alpha.text, /Waiting/)
  assert.equal(a.child.exitCode, null)
  bot.tap(alpha, /Approve/)
  await a.done
  assert.match(a.out(), /"allow"/)
})

test('a yes in the terminal closes the card, although Claude does not say so', async () => {
  // Claude leaves the hook running. Only the transcript shows that the call has a result.
  const transcript = join(ws.dir, 'session.jsonl')
  const add = (...blocks: any[]) => appendFileSync(transcript, `${JSON.stringify({ message: { content: blocks } })}\n`)
  const same = { command: 'git push', description: 'Dépôt ✓' }
  add({ type: 'text', text: 'é'.repeat(3_000_000) })
  add({ type: 'tool_use', id: 'earlier', name: 'Bash', input: same })
  add({ type: 'tool_result', tool_use_id: 'earlier', content: 'ok' })
  add({ type: 'tool_use', id: 'other', name: 'Bash', input: { command: 'ls' } }, { type: 'tool_use', id: 'this', name: 'Bash', input: same })
  const r = start(['claude'], env, ws.dir, JSON.stringify({ ...JSON.parse(input('Bash', same)), transcript_path: transcript }))
  live.push(r)
  const card = await bot.card(/Waiting/)
  add({ type: 'tool_result', tool_use_id: 'other', content: 'ok' })
  appendFileSync(transcript, 'not json, tool_use\n')
  await new Promise(done => setTimeout(done, 1500))
  assert.match(card.text, /Waiting/)
  add({ type: 'tool_result', tool_use_id: 'this', content: 'ok' })
  assert.equal(await r.done, 0)
  assert.equal(r.out(), '')
  assert.match(card.text, /Closed\. Claude is no longer waiting here/)
})

test('a no in the terminal closes the card', async () => {
  const r = hook(input('Bash', { command: 'a' }))
  const card = await bot.card(/Waiting/)
  r.child.kill('SIGTERM')
  await r.done
  assert.equal(r.out(), '')
  assert.match(card.text, /Closed\. Claude is no longer waiting here/)
})

test('a question with options is answered from its buttons', async () => {
  const question = { question: 'Which database?', header: 'DB', multiSelect: false, options: [{ label: 'PostgreSQL', description: 'Relational' }, { label: 'SQLite', description: 'One file' }] }
  const r = hook(input('AskUserQuestion', { questions: [question] }))
  bot.tap(await bot.card(/Which database/), /SQLite/)
  await r.done
  assert.deepEqual(JSON.parse(r.out()).hookSpecificOutput.decision.updatedInput, { questions: [question], answers: { 'Which database?': 'SQLite' } })
  assert.match(describe(call('AskUserQuestion', { questions: [{ ...question, options: [{ label: 'SQLite', preview: 'one file' }] }] }))!.subject.body, /Preview of SQLite:\none file/)
  assert.equal(describe(call('AskUserQuestion', { questions: [question, question] })), null)
  assert.equal(describe(call('AskUserQuestion', { questions: [{ ...question, multiSelect: true }] })), null)
})

test('every field of every tool reaches the reviewer', () => {
  for (const [tool, i] of [
    ['Edit', { file_path: '/work/api/a.ts', old_string: 'old\ntext', new_string: 'new text', replace_all: true }],
    ['Write', { file_path: '/work/api/b.ts', content: 'hello' }],
    ['Bash', { command: 'x', dangerouslyDisableSandbox: true, timeout: 5 }],
    ['mcp__db__query', { sql: 'drop table users', args: { force: true } }],
    ['ExitPlanMode', { plan: '1. Delete it', allowedPrompts: [{ tool: 'Bash', prompt: 'x' }] }],
  ] as const) {
    const { title, body } = describe(call(tool, i))!.subject
    for (const v of Object.values(i as Record<string, unknown>)) {
      for (const piece of typeof v === 'object' ? JSON.stringify(v).match(/\w{4,}/g)! : String(v).split('\n')) assert.ok(`${title}\n${body}`.includes(piece), `${tool} hides ${piece}`)
    }
  }
})

test('anything but a permission request is refused in a way that blocks the call', async () => {
  for (const bad of ['', '{}', '[]', 'null', input('Bash', 'x'), input('Bash', {}, 'Stop'), input('Bash', { command: 'x' }, 'PreToolUse')]) assert.equal(parseCall(bad), null)
  const r = hook(input('Bash', { command: 'x' }, 'PreToolUse'))
  assert.equal(await r.done, 2)
  assert.equal(r.out(), '')
  assert.match(r.err(), /claude --settings/)
  const { hooks, permissions } = JSON.parse(settings)
  assert.ok(hooks.PermissionRequest[0].hooks[0].command.startsWith('workroom-relay claude'))
  assert.ok(permissions.ask.includes('Bash(git push *)'))
})

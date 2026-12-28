import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, test } from 'node:test'
import { start, workspace, type Running } from './cli.ts'
import { encodeAction } from '../src/card.ts'
import { Store } from '../src/store.ts'
import { FakeTelegram, TOKEN, until } from './fake-telegram.ts'

let bot: FakeTelegram
let ws: ReturnType<typeof workspace>
let env: Record<string, string>
let live: Running[]

beforeEach(async () => {
  bot = await new FakeTelegram().start()
  ws = workspace()
  live = []
  env = {
    WORKROOM_RELAY_HOME: join(ws.dir, 'state'), WORKROOM_RELAY_TELEGRAM_API: bot.url, WORKROOM_RELAY_TELEGRAM_TOKEN: TOKEN,
    WORKROOM_RELAY_TELEGRAM_CHAT: '777', WORKROOM_RELAY_APPROVERS: 'telegram:42',
  }
  writeFileSync(join(ws.dir, 'plan.txt'), 'replace api-7 with api-8\n')
  writeFileSync(join(ws.dir, 'deploy.sh'), '#!/bin/sh\necho ran >> ran.txt\nexit ${1:-0}\n')
  chmodSync(join(ws.dir, 'deploy.sh'), 0o755)
})
afterEach(async () => { for (const r of live) r.child.kill('SIGKILL'); await bot.stop(); ws.clean() })

const go = (...args: string[]) => { const r = start(args, env, ws.dir); live.push(r); return r }
const ran = () => existsSync(join(ws.dir, 'ran.txt')) ? readFileSync(join(ws.dir, 'ran.txt'), 'utf8').trim().split('\n').length : 0
const deploy = (...extra: string[]) => go('run', 'Deploy api', '--file', 'plan.txt', ...extra, '--', './deploy.sh')

test('one tap runs the command once, and the card reports how it ended', async () => {
  const r = deploy()
  const card = await bot.card(/Waiting for your decision/)
  assert.match(card.text, /replace api-7 with api-8/)
  assert.match(card.text, /Runs: \.\/deploy\.sh/)
  assert.equal(ran(), 0)
  bot.tap(card, /^Approve [0-9a-f]{8}$/)
  assert.equal(await r.done, 0)
  assert.equal(ran(), 1)
  assert.match(card.text, /Approved by Ada at .*Finished in/)
  assert.deepEqual(card.buttons, [])
  assert.match(r.err(), /approved by Ada/)
  assert.equal(r.out(), '')
})

test('a denial runs nothing and carries the note back to the script', async () => {
  const r = deploy()
  const card = await bot.card(/Waiting/)
  bot.replyTo(card, 'No sugar. Wait for the migration.')
  await until(() => /Note from Ada/.test(card.text))
  assert.equal(ran(), 0)
  assert.match(card.text, /Waiting for your decision/, 'a reply must not decide')
  bot.tap(card, /Deny/)
  assert.equal(await r.done, 10)
  assert.equal(ran(), 0)
  assert.match(r.err(), /denied by Ada\. Nothing ran\. Note: No sugar\. Wait for the migration\./)
})

test('content that changes after the tap does not run', async () => {
  const r = deploy()
  const card = await bot.card(/Waiting/)
  writeFileSync(join(ws.dir, 'plan.txt'), 'drop the database\n')
  bot.tap(card, /Approve/)
  assert.equal(await r.done, 12)
  assert.equal(ran(), 0)
  assert.match(r.err(), /plan\.txt changed after it was approved/)
  assert.match(card.text, /the content changed afterwards\. Nothing ran/)
})

test('a script that is edited after the tap does not run, even when nobody asked to pin it', async () => {
  writeFileSync(join(ws.dir, 'deploy.sh'), '#!/bin/sh\necho reviewed > ran\n', { mode: 0o755 })
  const same = go('run', 'Deploy', '--', './deploy.sh')
  const first = await bot.card(/Deploy/)
  assert.match(first.text, /Also pinned: deploy\.sh/)
  bot.tap(first, /Approve/)
  assert.equal(await same.done, 0, same.err())
  bot.messages.length = 0
  const edited = go('run', 'Deploy', '--', './deploy.sh')
  const second = await bot.card(/Deploy/)
  writeFileSync(join(ws.dir, 'deploy.sh'), '#!/bin/sh\necho edited > ran\n')
  bot.tap(second, /Approve/)
  assert.equal(await edited.done, 12)
  assert.match(edited.err(), /deploy\.sh changed after it was approved/)
  assert.equal(readFileSync(join(ws.dir, 'ran'), 'utf8'), 'reviewed\n')
})

test('five taps from two approvers make one decision and one run', async () => {
  env.WORKROOM_RELAY_APPROVERS = 'telegram:42,telegram:43'
  const r = deploy()
  const card = await bot.card(/Waiting/)
  const saved = { ...card, buttons: [...card.buttons] }
  for (const [label, from] of [[/Approve/, 42], [/Approve/, 42], [/Deny/, 43], [/Approve/, 43], [/Deny/, 42]] as const) bot.tap(saved, label, from)
  assert.equal(await r.done, 0)
  assert.equal(ran(), 1)
  assert.match(card.text, /Approved by Ada/)
})

test('a person outside the approver list is refused and told so', async () => {
  const r = deploy()
  const card = await bot.card(/Waiting/)
  bot.tap(card, /Approve/, 666)
  const answer = await until(() => bot.answers[0])
  assert.match(answer.text, /not an approver/)
  assert.equal(answer.show_alert, true)
  assert.equal(ran(), 0)
  bot.tap(card, /Deny/)
  assert.equal(await r.done, 10)
})

test('newer content replaces the older card, whose button is then refused', async () => {
  const first = deploy()
  const old = await bot.card(/Waiting/)
  const saved = { ...old, buttons: [...old.buttons] }
  writeFileSync(join(ws.dir, 'plan.txt'), 'replace api-7 with api-9\n')
  const second = deploy()
  assert.equal(await first.done, 13)
  const fresh = await bot.card(/api-9/)
  await until(() => /Replaced/.test(old.text))
  bot.tap(saved, /Approve/)
  await until(() => bot.answers.some(a => /different version/.test(a.text)))
  assert.equal(ran(), 0)
  bot.tap(fresh, /Approve/)
  assert.equal(await second.done, 0)
  assert.equal(ran(), 1)
})

test('no answer in time runs nothing, and a late tap is refused', async () => {
  const r = deploy('--expires', '1s')
  const card = await bot.card(/Waiting/)
  const saved = { ...card, buttons: [...card.buttons] }
  assert.equal(await r.done, 11)
  assert.match(card.text, /Expired at .*Nothing ran/)
  const next = go('ask', 'Something else')
  bot.tap(saved, /Approve/)
  await until(() => bot.answers.some(a => /expired/.test(a.text)))
  bot.tap(await bot.card(/Something else/), /Approve/)
  assert.equal(await next.done, 0)
  assert.equal(ran(), 0)
})

test('a killed script rejoins the same card, and a tap made while it was down counts', async () => {
  const r = deploy()
  const card = await bot.card(/Waiting/)
  const db = new DatabaseSync(join(ws.dir, 'state', 'relay.db'), { timeout: 5000 })
  await until(() => (db.prepare('SELECT count(*) AS n FROM deliveries').get() as any).n === 1)
  db.close()
  r.child.kill('SIGKILL')
  await r.done
  bot.tap(card, /Approve/)
  const began = Date.now()
  const again = deploy()
  assert.equal(await again.done, 0)
  assert.ok(Date.now() - began < 10_000, 'a dead process must not hold the chat')
  assert.equal(ran(), 1)
  assert.equal(bot.messages.filter(m => /Deploy api/.test(m.text)).length, 1, 'the card must not be sent twice')
})

test('a crash right after sending leaves two cards, and one tap settles both', async () => {
  bot.swallowNextSend = true
  const r = deploy()
  const lost = await bot.card(/Waiting/)
  r.child.kill('SIGKILL')
  await r.done
  const again = deploy()
  await until(() => bot.messages.filter(m => /Deploy api/.test(m.text)).length === 2)
  bot.tap(lost, /Approve/)
  assert.equal(await again.done, 0)
  assert.equal(ran(), 1)
  for (const m of bot.messages) assert.match(m.text, /Approved by Ada .*Finished/)
})

test('scripts that wait together share one reader, and the others carry on when it leaves', async () => {
  const names = ['One', 'Two', 'Three']
  const waiting = names.map(n => go('ask', `Question ${n}`))
  for (const n of names) await bot.card(new RegExp(`Question ${n}`))
  for (const [i, n] of names.entries()) {
    bot.tap(await bot.card(new RegExp(`Question ${n}`)), /Approve/)
    assert.equal(await waiting[i]!.done, 0)
  }
  assert.equal(bot.maxReaders, 1)
  for (const m of bot.messages) assert.match(m.text, /Approved by Ada/)
})

test('two copies of the same request share one card, and only one of them may use the answer', async () => {
  const a = deploy(), b = deploy()
  const card = await bot.card(/Waiting/)
  await until(() => /waiting/.test(a.err()) && /waiting/.test(b.err()))
  bot.tap(card, /Approve/)
  assert.deepEqual([await a.done, await b.done].sort(), [0, 13])
  assert.equal(ran(), 1)
  assert.equal(bot.messages.length, 1)
})

test('a failing command returns its own code and sends a notification', async () => {
  const r = go('run', 'Deploy api', '--', './deploy.sh', '7')
  bot.tap(await bot.card(/Waiting/), /Approve/)
  assert.equal(await r.done, 7)
  const notice = await bot.card(/^Failed: Deploy api\. Exit 7/)
  assert.equal(notice.replyTo, bot.messages[0]!.id)
})

test('Ctrl-C withdraws the request, so a later tap cannot approve it', async () => {
  const r = deploy()
  const card = await bot.card(/Waiting/)
  r.child.kill('SIGINT')
  assert.equal(await r.done, 130)
  assert.match(card.text, /Withdrawn/)
  assert.deepEqual(card.buttons, [])
})

test('Ctrl-C right after a tap still runs nothing, and the card says so', async () => {
  // Relay looks for a decision four times a second. A tap that it has not seen yet must lose to Ctrl-C.
  for (let i = 0; ; i++) {
    const r = deploy('--key', `try-${i}`)
    await until(() => bot.messages.length > i)
    const card = bot.messages[i]!
    const store = new Store(join(ws.dir, 'state', 'relay.db'))
    const request = await until(() => store.list()[0])
    store.decide(request.id, request.digest, { id: 'telegram:42', name: 'Ada' }, { kind: 'approve', choice: null }, ['telegram:42'])
    r.child.kill('SIGINT')
    const code = await r.done
    store.close()
    // Relay may see the tap in the instant between those two lines. Then try again.
    if (code === 0 && i < 4) continue
    assert.equal(code, 130)
    assert.equal(ran(), i)
    assert.match(card.text, /Approved by Ada .* but the script was stopped first\. Nothing ran/)
    return
  }
})

test('ask prints the chosen value and nothing else on standard output', async () => {
  const r = go('ask', 'Which region?', '--choice', 'us-east', '--choice', 'eu-west')
  bot.tap(await bot.card(/Which region/), /eu-west/)
  assert.equal(await r.done, 0)
  assert.equal(r.out(), 'eu-west\n')
})

test('ask --json prints a receipt that names the decider and the version', async () => {
  const r = go('ask', 'Ship it?', '--file', 'plan.txt', '--json')
  bot.tap(await bot.card(/Ship it/), /Approve/)
  assert.equal(await r.done, 0)
  const receipt = JSON.parse(r.out())
  assert.equal(receipt.state, 'approved')
  assert.deepEqual(receipt.decidedBy, { id: 'telegram:42', name: 'Ada' })
  assert.match(receipt.version, /^[0-9a-f]{64}$/)
  assert.equal(receipt.files[0].path, 'plan.txt')
})

test('text that does not fit is attached in full above the card', async () => {
  const body = Array.from({ length: 900 }, (_, i) => `line ${i} changes something`).join('\n')
  writeFileSync(join(ws.dir, 'plan.txt'), body)
  const r = deploy()
  const card = await bot.card(/Waiting/)
  assert.match(card.text, /Only the first 900 of [\d,]+ characters fit here\. Read the attached file/)
  const doc = bot.messages.find(m => m.document)!
  assert.ok(doc.document!.includes('line 899 changes something'))
  assert.equal(card.replyTo, doc.id)
  bot.tap(card, /Deny/)
  assert.equal(await r.done, 10)
})

test('Telegram outages and rate limits are waited out', async () => {
  bot.faults.push(
    { method: 'sendMessage', status: 502, body: {} },
    { method: 'sendMessage', status: 429, body: { ok: false, description: 'Too Many Requests', parameters: { retry_after: 1 } } },
    { method: 'getUpdates', status: 500, body: {} },
  )
  const r = deploy()
  bot.tap(await bot.card(/Waiting/), /Approve/)
  assert.equal(await r.done, 0)
  assert.equal(ran(), 1)
})

test('a rejected token stops at once, runs nothing and never appears in the output', async () => {
  env.WORKROOM_RELAY_TELEGRAM_TOKEN = '987654321:BBEwrongwrongwrongwrongwrongwrongwr'
  const r = deploy()
  assert.equal(await r.done, 69)
  assert.equal(ran(), 0)
  assert.match(r.err(), /rejected the bot token/)
  assert.ok(!(r.err() + r.out()).includes('BBEwrong'))
})

test('a bot that uses a webhook is refused with the way out', async () => {
  bot.faults.push({ method: 'getUpdates', status: 409, body: { ok: false, description: "Conflict: can't use getUpdates method while webhook is active" } })
  const r = deploy()
  assert.equal(await r.done, 69)
  assert.match(r.err(), /Give Relay its own bot/)
})

test('forged and malformed button data changes nothing', async () => {
  const r = deploy()
  const card = await bot.card(/Waiting/)
  const good = card.buttons[0]!.callback_data
  for (const data of ['', 'x', 'r1|a|zzzzzzzzzz|0000000000000000', good.replace(/[0-9a-f]{16}$/, '0000000000000000'), good.replace('|a|', '|c3|'), `${good} `]) bot.tap(card, /Approve/, 42, data || ' ')
  await until(() => bot.answers.length >= 3)
  assert.equal(ran(), 0)
  bot.tap(card, /Approve/)
  assert.equal(await r.done, 0)
  assert.equal(ran(), 1)
})

test('without a chat or a terminal the command does not run', async () => {
  for (const k of Object.keys(env)) if (k !== 'WORKROOM_RELAY_HOME') delete env[k]
  const r = deploy()
  assert.equal(await r.done, 69)
  assert.equal(ran(), 0)
  assert.match(r.err(), /workroom-relay init/)
})

test('init pairs only the person who sends the code, then proves the loop with a test card', async () => {
  for (const k of ['WORKROOM_RELAY_TELEGRAM_TOKEN', 'WORKROOM_RELAY_TELEGRAM_CHAT', 'WORKROOM_RELAY_APPROVERS']) delete env[k]
  env.WORKROOM_RELAY_INIT_NO_TTY = '1'
  // Someone invited before a token was replaced. People from another chat service do not carry over.
  mkdirSync(join(ws.dir, 'state'))
  writeFileSync(join(ws.dir, 'state', 'config.json'), JSON.stringify({ approvers: [{ id: 'telegram:43', name: 'Grace' }, { id: 'slack:U1', name: 'Linus' }] }))
  const r = start(['init'], env, ws.dir, `${TOKEN}\n`)
  live.push(r)
  const code = await until(() => /\?start=(\d{8})/.exec(r.err())?.[1])
  const say = (from: number, text: string) => bot.push({ message: { message_id: 1, from: { id: from, first_name: from === 42 ? 'Ada' : 'Mallory' }, chat: { id: from === 42 ? 777 : 666 }, text } })
  say(666, '/start')
  say(666, '/start 00000000')
  say(42, `/start ${code}`)
  bot.tap(await bot.card(/Relay test card/), /Approve/)
  assert.equal(await r.done, 0)
  const path = join(ws.dir, 'state', 'config.json')
  const config = JSON.parse(readFileSync(path, 'utf8'))
  assert.deepEqual(config.approvers, [{ id: 'telegram:42', name: 'Ada' }, { id: 'telegram:43', name: 'Grace' }])
  assert.match(r.err(), /Still approvers from before: Grace/)
  assert.equal(config.telegram.chat, '777')
  const { statSync } = await import('node:fs')
  assert.equal(statSync(path).mode & 0o777, 0o600)
})

test('taps still count while someone is being invited', async () => {
  const invite = go('invite')
  const code = await until(() => /\?start=(\d{8})/.exec(invite.err())?.[1])
  const r = go('ask', 'Ship it?', '--expires', '20s')
  const store = await until(() => existsSync(join(ws.dir, 'state', 'relay.db')) && new Store(join(ws.dir, 'state', 'relay.db')))
  const request = await until(() => store.list()[0])
  store.close()
  // The card itself waits until the invitation is over, so this is a tap on a card sent earlier.
  bot.push({ callback_query: { id: '1', from: { id: 42, first_name: 'Ada' }, data: encodeAction('a', request), message: { message_id: 1, chat: { id: 777 } } } })
  assert.equal(await r.done, 0)
  bot.push({ message: { message_id: 2, from: { id: 43, first_name: 'Grace' }, chat: { id: 43 }, text: `/start ${code}` } })
  assert.equal(await invite.done, 0)
  // The list comes from the environment here, so the file could not have helped, and it must not receive the token.
  assert.match(invite.err(), /add telegram:43 to it/)
  assert.ok(!existsSync(join(ws.dir, 'state', 'config.json')))
  env.WORKROOM_RELAY_APPROVERS = ''
  writeFileSync(join(ws.dir, 'state', 'config.json'), JSON.stringify({ approvers: [{ id: 'telegram:42', name: 'Ada' }], other: 1 }))
  const next = go('invite')
  const again = await until(() => /\?start=(\d{8})/.exec(next.err())?.[1])
  bot.push({ message: { message_id: 3, from: { id: 43, first_name: 'Grace' }, chat: { id: 43 }, text: `/start ${again}` } })
  assert.equal(await next.done, 0)
  assert.match(next.err(), /Grace can now approve/)
  assert.deepEqual(JSON.parse(readFileSync(join(ws.dir, 'state', 'config.json'), 'utf8')), { approvers: [{ id: 'telegram:42', name: 'Ada' }, { id: 'telegram:43', name: 'Grace' }], other: 1 })
})

test('serve sends a waiting Smithers run to chat, answers it once and stops cleanly', async () => {
  const bin = join(ws.dir, 'node_modules', '.bin')
  mkdirSync(bin, { recursive: true })
  const waiting = { runId: 'run-1', flowId: 'deploy', question: 'Deploy api?', waits: [], approval: { target: { _tag: 'Node', runId: 'run-1', requestId: 'gate', digest: 'v1', envelope: { capabilities: [], flows: [], budget: {} } }, scope: 'run', idempotencyKey: 'k' } }
  writeFileSync(join(ws.dir, 'waiting.json'), JSON.stringify([waiting]))
  writeFileSync(join(bin, 'smthrs'), '#!/bin/sh\nif [ "$2" = list ]; then cat waiting.json; else echo "$2" >> answers; echo "[]" > waiting.json; echo "{}"; fi\n', { mode: 0o755 })
  const r = go('serve', '--smithers', '.', '--every', '1s')
  bot.tap(await bot.card(/Deploy api\?/), /Approve/)
  await until(() => existsSync(join(ws.dir, 'answers')))
  await until(() => bot.messages.some(m => /Deploy api\?/.test(m.text) && !m.buttons.length))
  r.child.kill('SIGINT')
  assert.equal(await r.done, 0, r.err())
  assert.equal(readFileSync(join(ws.dir, 'answers'), 'utf8'), 'approve\n')
  assert.match(r.err(), /serving Telegram for \.\. /)
})

test('serve names a Smithers failure once and keeps going', async () => {
  const bin = join(ws.dir, 'node_modules', '.bin')
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, 'smthrs'), '#!/bin/sh\necho x >> polls; echo "no workspace here" >&2; exit 1\n', { mode: 0o755 })
  const r = go('serve', '--smithers', '.', '--every', '1s')
  await until(() => existsSync(join(ws.dir, 'polls')) && readFileSync(join(ws.dir, 'polls'), 'utf8').length >= 4)
  r.child.kill('SIGTERM')
  assert.equal(await r.done, 0)
  assert.equal(r.err().match(/no workspace here/g)?.length, 1, r.err())
})

test('doctor reports the bot, the chat and the approvers, or what is wrong', async () => {
  const good = go('doctor')
  assert.equal(await good.done, 0, good.err())
  assert.match(good.err(), /@relay_test_bot in Deploys[\s\S]*telegram:42[\s\S]*Ready\./)
  bot.faults.push({ method: 'getWebhookInfo', status: 200, body: { ok: true, result: { url: 'https://example.com' } } })
  const hooked = go('doctor')
  assert.equal(await hooked.done, 69)
  assert.match(hooked.err(), /Give Relay its own bot/)
  for (const k of Object.keys(env)) if (k !== 'WORKROOM_RELAY_HOME') delete env[k]
  const none = go('doctor')
  assert.equal(await none.done, 69)
  assert.match(none.err(), /Not connected\. .*Run workroom-relay init/)
})

test('list and show give the decision and its history', async () => {
  const r = deploy()
  bot.tap(await bot.card(/Waiting/), /Approve/)
  await r.done
  const list = go('list'); await list.done
  assert.match(list.out(), /Deploy api\n.*Approved by Ada/)
  const id = list.out().split(' ')[0]!
  const show = go('show', id); await show.done
  assert.match(show.out(), /replace api-7 with api-8/)
  assert.match(show.out(), /opened[\s\S]*approved {2}Ada \(telegram:42\)[\s\S]*running[\s\S]*finished/)
})

test('an approval that cannot be recorded runs nothing and does not leave the process hanging', async () => {
  const r = deploy()
  const card = await bot.card(/Waiting/)
  const db = new DatabaseSync(join(ws.dir, 'state', 'relay.db'), { timeout: 5000 })
  db.exec(`CREATE TRIGGER boom BEFORE UPDATE OF outcome ON requests BEGIN SELECT RAISE(ABORT, 'boom'); END`)
  db.close()
  bot.tap(card, /Approve/)
  const code = await Promise.race([r.done, new Promise(done => setTimeout(() => done('still running'), 6000))])
  assert.equal(code, 70)
  assert.match(r.err(), /unexpected failure.*boom/)
  assert.equal(ran(), 0)
})

test('a reader that closes the pipe early gets no stack trace', async () => {
  const store = new Store(join(ws.dir, 'state', 'relay.db'))
  for (let i = 0; i < 50; i++) store.open({ key: `k${i}`, subject: { title: `Request ${i}`, body: '', files: [], command: null, git: null, choices: [], external: null }, origin: 'test', source: { kind: 'script' }, approvers: ['telegram:42'], ttl: 1e6 })
  store.close()
  const list = go('list')
  list.child.stdout!.destroy()
  assert.equal(await list.done, 141)
  assert.equal(list.err(), '')
})

test('every command answers --help without doing anything', async () => {
  for (const verb of ['init', 'run', 'ask', 'claude', 'serve', 'invite', 'list', 'show', 'doctor']) {
    const r = go(verb, '--help')
    assert.equal(await r.done, 0, verb)
    assert.match(r.out(), /^workroom-relay: /, verb)
  }
  assert.deepEqual(bot.calls, [])
})

test('mistakes are explained before anything is sent', async () => {
  for (const [args, message] of [
    [['run', 'Deploy', 'api', '--', 'x'], /Put the title in quotes/],
    [['run', 'Deploy api'], /Put the command after --/],
    [['ask', 'x', '--file', 'missing.txt'], /missing\.txt cannot be read \(ENOENT\)/],
    [['ask', 'x', '--expires', 'soon'], /Write --expires/],
    [['ask', 'x', '--colour'], /colour/],
    [['frobnicate'], /There is no command/],
  ] as const) {
    const r = go(...args)
    assert.equal(await r.done, 2, args.join(' '))
    assert.match(r.err(), message)
  }
  assert.equal(bot.messages.length, 0)
})

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import type { Card } from '../src/card.ts'
import { encodeAction } from '../src/card.ts'
import { ChannelError, type Channel } from '../src/channel.ts'
import { Engine } from '../src/engine.ts'
import { Store } from '../src/store.ts'

const ada = { id: 'telegram:42', name: 'Ada' }

function rig() {
  const clock = { now: 1_000_000 }
  const store = new Store(':memory:', () => clock.now)
  const drawn: Array<{ message: string; status: string }> = []
  const fail: { send: unknown; redraw: unknown } = { send: null, redraw: null }
  let next = 1
  const channel = (place: string, slow = async () => {}): Channel => ({
    name: 'telegram', place, limit: 4000,
    async send(c: Card) { await slow(); if (fail.send) throw fail.send; const message = `${place}/${next++}`; drawn.push({ message, status: c.status }); return message },
    async redraw(c: Card, _, message) { if (fail.redraw) throw fail.redraw; drawn.push({ message, status: c.status }) },
    async announce() {},
    receive: (_, signal) => new Promise(done => signal.addEventListener('abort', () => done(), { once: true })),
  })
  const engine = (place = '1', leaseMs = 45_000, slow?: () => Promise<void>) => new Engine({ store, leaseMs, channel: channel(place, slow), approvers: () => [ada.id], say: () => {}, tickMs: 5 })
  const open = () => store.open({ key: 'k', subject: { title: 'Deploy', body: '', files: [], command: null, git: null, choices: [], external: null }, origin: 'test', source: { kind: 'script' }, approvers: [ada.id], ttl: 1000 }).request
  return { clock, store, drawn, fail, engine, open }
}

test('a card whose update was refused once is drawn again when its state changes', async () => {
  const { store, drawn, fail, engine, open } = rig()
  const e = engine(), r = open()
  await e.reconcile()
  store.annotate(r.id, ada, 'careful', [ada.id])
  fail.redraw = new ChannelError('rejected', 'no')
  await e.reconcile()
  fail.redraw = null
  // The buttons on the first card still work, so the script keeps waiting.
  const waiting = await e.settled(r.id, AbortSignal.timeout(20))
  assert.equal(waiting.state, 'pending')
  store.decide(r.id, r.digest, ada, { kind: 'approve', choice: null }, [ada.id])
  await e.reconcile()
  assert.match(drawn.at(-1)!.status, /^Approved by Ada/)
})

test('an unexpected fault stops the wait instead of leaving a script hanging', async () => {
  const { fail, engine, open } = rig()
  const e = engine(), r = open()
  fail.send = new TypeError('boom')
  await e.run(AbortSignal.timeout(2000))
  assert.match(e.fatal!.message, /boom/)
  await assert.rejects(e.settled(r.id, new AbortController().signal), ChannelError)
})

test('a deleted card is sent again while its request waits', async () => {
  const { store, drawn, fail, engine, open } = rig()
  const e = engine(), r = open()
  await e.reconcile()
  store.annotate(r.id, ada, 'careful', [ada.id])
  fail.redraw = new ChannelError('gone', 'message to edit not found')
  await e.reconcile()
  await e.reconcile()
  assert.deepEqual(drawn.map(d => d.message), ['1/1', '1/2'])
})

test('a prompt whose Claude session was killed is closed by the next Relay process', async () => {
  const { store, engine } = rig()
  const gone = spawnSync(process.execPath, ['-e', '']).pid
  const ask = (pid: number, body: string) => store.open({ key: body, subject: { title: 'Bash', body, files: [], command: null, git: null, choices: [], external: null }, origin: 'test', source: { kind: 'claude', pid }, approvers: [ada.id], ttl: 1000 }).request
  const dead = ask(gone, 'a'), live = ask(process.pid, 'b')
  // Claude asked again after a crash. The prompt belongs to the new hook.
  const again = ask(gone, 'c')
  assert.equal(ask(process.pid, 'c').id, again.id)
  await engine().reconcile()
  assert.deepEqual([dead, live, again].map(r => store.get(r.id)!.state), ['withdrawn', 'pending', 'pending'])
})

test('a slow upload does not cost a process its turn at the chat', async () => {
  const { clock, store, drawn, engine, open } = rig()
  const e = engine('1', 60, () => new Promise(done => setTimeout(done, 300)))
  open()
  const stop = new AbortController()
  const running = e.run(stop.signal)
  const began = Date.now()
  let taken = false
  while (Date.now() - began < 250) {
    clock.now = 1_000_000 + Date.now() - began
    taken ||= store.lease(`${process.pid}:other`, 60)
    await new Promise(done => setTimeout(done, 5))
  }
  stop.abort()
  await running
  assert.equal(taken, false)
  assert.equal(drawn.length, 1)
})

test('after Relay moves to another chat, a waiting request gets a card there', async () => {
  const { drawn, engine, open } = rig()
  open()
  await engine('1').reconcile()
  await engine('2').reconcile()
  assert.deepEqual(drawn.map(d => d.message), ['1/1', '2/2'])
})

test('a second tap on an approval that nothing used is told the truth', async () => {
  const { clock, store, engine, open } = rig()
  const r = open()
  store.decide(r.id, r.digest, ada, { kind: 'approve', choice: null }, [ada.id])
  clock.now += 2000
  let said = ''
  await engine().incoming({ kind: 'tap', actor: ada, data: encodeAction('a', r), place: '1', message: '', reply: async t => { said = t } })
  assert.equal(said, 'This approval was not used in time. Nothing ran.')
})

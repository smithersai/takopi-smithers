import assert from 'node:assert/strict'
import { test } from 'node:test'
import { answerable, parseWaiting, Smithers } from '../src/smithers.ts'
import { Store } from '../src/store.ts'

const ada = { id: 'telegram:42', name: 'Ada' }
const gate = (digest = 'v1', runId = 'run-1') => ({
  runId, flowId: 'deploy', question: 'Deploy api?', waits: [],
  approval: { target: { _tag: 'Node', runId, requestId: 'gate', digest, envelope: { capabilities: ['proc:spawn:*'], flows: [], budget: {} } }, scope: 'run', idempotencyKey: 'approve:gate' },
})
const question = (request: any, attempt = 1) => ({ runId: 'run-2', flowId: 'release', question: 'Ship v1?', waits: [{ runId: 'run-2', name: 'release', attempt, request }] })

function rig(rows: any[]) {
  const store = new Store(':memory:')
  const calls: string[][] = []
  const said: string[] = []
  const state = { rows, answer: { code: 0, stdout: '{}', stderr: '' } }
  const s = new Smithers({
    store, dir: '/work', ttl: 1e6, every: 10, approvers: () => [ada.id], say: l => said.push(l),
    exec: async args => {
      if (args[1] === 'list') return { code: 0, stdout: JSON.stringify(state.rows), stderr: '' }
      calls.push(args)
      return state.answer
    },
  })
  const tap = (yes: boolean, choice: string | null = null) => {
    const r = store.list()[0]!
    return store.decide(r.id, r.digest, ada, yes ? { kind: 'approve', choice } : { kind: 'deny' }, [ada.id])
  }
  return { store, calls, said, state, s, tap }
}

test('a gate is delivered back exactly as Smithers wrote it, once', async () => {
  const { store, calls, s, tap } = rig([gate()])
  await s.tick(); await s.tick()
  assert.equal(store.list().length, 1)
  assert.match(store.list()[0]!.subject.body, /Grants: proc:spawn:\*/)
  tap(true)
  await s.tick(); await s.tick()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0]!.slice(0, 2), ['approvals', 'approve'])
  assert.deepEqual(JSON.parse(calls[0]![2]!), gate().approval)
  assert.deepEqual(calls[0]!.slice(3), ['--scope', 'run', '--json'])
  assert.equal(store.list()[0]!.outcome!.kind, 'used')
})

test('a denial is delivered as a denial', async () => {
  const { calls, s, tap } = rig([gate()])
  await s.tick(); tap(false); await s.tick()
  assert.deepEqual(calls[0]!.slice(0, 2), ['approvals', 'deny'])
})

test('a gate whose pinned content changes becomes a new version and voids the old card', async () => {
  const { store, state, s } = rig([gate('v1')])
  await s.tick()
  state.rows = [gate('v2')]
  await s.tick()
  assert.deepEqual(store.list().map(r => r.state), ['pending', 'replaced'])
})

test('a gate settled in Smithers closes the card', async () => {
  const { store, state, s } = rig([gate()])
  await s.tick()
  state.rows = []
  await s.tick()
  assert.equal(store.list()[0]!.state, 'elsewhere')
})

test('an outage keeps the decision and retries it; a refusal is final and shown', async () => {
  const { store, calls, state, s, tap } = rig([gate()])
  await s.tick(); tap(true)
  state.answer = { code: 1, stdout: '', stderr: 'database is locked' }
  await assert.rejects(s.tick(), /not delivered: database is locked/)
  assert.equal(store.list()[0]!.outcome, null)
  state.answer = { code: 1, stdout: JSON.stringify({ code: 'AlreadyResolved', message: 'decided' }), stderr: '' }
  await s.tick(); await s.tick()
  assert.equal(calls.length, 2)
  assert.deepEqual(store.list()[0]!.outcome!.kind, 'refused')
})

test('one undeliverable decision does not hide other waiting runs', async () => {
  const { store, state, s, tap } = rig([gate()])
  await s.tick(); tap(true)
  state.answer = { code: 1, stdout: '', stderr: 'locked' }
  state.rows = [gate(), gate('v1', 'run-9')]
  await assert.rejects(s.tick())
  assert.equal(store.list().filter(r => r.state === 'pending').length, 1)
})

test('yes-or-no and multiple-choice questions are answered with a signal', async () => {
  const confirm = rig([question({ kind: 'confirm' })])
  await confirm.s.tick(); confirm.tap(false); await confirm.s.tick()
  assert.deepEqual(confirm.calls[0], ['runs', 'signal', 'run-2', '{"name":"release","payload":false}', '--json'])
  const select = rig([question({ kind: 'select', options: ['ship', 'hold'] })])
  await select.s.tick(); select.tap(true, 'hold'); await select.s.tick()
  assert.deepEqual(select.calls[0], ['runs', 'signal', 'run-2', '{"name":"release","payload":"hold"}', '--json'])
})

test('a signal is never repeated once its question has moved on', async () => {
  const { store, calls, state, s, tap } = rig([question({ kind: 'confirm' })])
  await s.tick(); tap(true)
  state.answer = { code: 1, stdout: '', stderr: 'connection reset' }
  await assert.rejects(s.tick())
  state.rows = [question({ kind: 'confirm' }, 2)]
  await s.tick()
  assert.equal(calls.length, 1)
  const outcome = store.list().find(r => r.state === 'approved')!.outcome!
  assert.ok(outcome.kind === 'refused' && /never confirmed/.test(outcome.detail), 'an answer nobody confirmed is not reported as delivered')
  assert.equal(store.list().filter(r => r.state === 'pending').length, 1, 'the second attempt is asked again')
})

test('a question that needs typing is reported once and left to the terminal', async () => {
  const { store, said, s } = rig([question({ kind: 'ask' })])
  await s.tick(); await s.tick()
  assert.equal(store.list().length, 0)
  assert.equal(said.length, 1)
  assert.match(said[0]!, /Answer it with smthrs/)
})

test('unknown output is an error, not an empty inbox', () => {
  assert.throws(() => parseWaiting('{"items": 3}'))
  assert.throws(() => parseWaiting('Run `smthrs init` first'))
  assert.deepEqual(parseWaiting('[]'), [])
  assert.equal(answerable({ ...parseWaiting(JSON.stringify([gate()]))[0]!, waits: [{ name: 'a' }, { name: 'b' }] }), null)
})

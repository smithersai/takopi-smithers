import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { Store, type Actor, type Request, type Verdict } from '../src/store.ts'
import type { Subject } from '../src/subject.ts'

const subject = (body: string, choices: string[] = []): Subject => ({ title: 'Deploy', body, files: [], command: ['./deploy.sh'], git: null, choices, external: null })
const ada: Actor = { id: 'telegram:42', name: 'Ada' }
const mallory: Actor = { id: 'telegram:666', name: 'Mallory' }
const approve: Verdict = { kind: 'approve', choice: null }
const deny: Verdict = { kind: 'deny' }

function fresh() {
  const clock = { now: 1_000_000 }
  const store = new Store(':memory:', () => clock.now)
  const open = (body: string) => store.open({ key: 'deploy', subject: subject(body), origin: 'test', source: { kind: 'script' }, approvers: [ada.id], ttl: 100 }).request
  return { clock, store, open }
}

/**
 * Explores every order of these operations and checks the store against a small independent model after each step.
 * The alphabet covers both versions of the content, an outsider, a removed approver, stale buttons, two callers that
 * claim the same answer, the deadline and a process restart.
 */
test('no order of taps, replacements, deadlines and restarts can break the approval rules', () => {
  type Model = {
    versions: Array<{ id: string; body: string; opened: number; state: string; claimed: boolean; by: string | null }>
    now: number
  }
  const ops = ['open-a', 'open-b', 'approve-first', 'approve-last', 'deny-last', 'outsider', 'removed', 'claim-first', 'claim-last', 'wait', 'withdraw', 'stop'] as const
  let sequences = 0, approvedRuns = 0
  const walk = (path: Array<typeof ops[number]>) => {
    const { clock, store } = fresh()
    const m: Model = { versions: [], now: clock.now }
    for (const op of path) {
      const expire = () => { for (const v of m.versions) if (v.state === 'pending' && m.now >= v.opened + 100) v.state = 'expired' }
      const first = m.versions[0], last = m.versions.at(-1)
      const target = op.endsWith('first') ? first : last
      const tap = (who: Actor, verdict: Verdict, configured = [ada.id]) => {
        if (!target) return
        const digest = store.get(target.id)!.digest
        expire()
        const result = store.decide(target.id, digest.slice(0, 16), who, verdict, configured)
        const allowed = who.id === ada.id && configured.includes(ada.id)
        const expected = !allowed ? 'forbidden' : target.state === 'expired' ? 'expired' : target.state !== 'pending' ? 'already' : 'decided'
        assert.equal(result.kind, expected, `${path.join(' ')} at ${op}`)
        if (expected === 'decided') { target.state = verdict.kind === 'approve' ? 'approved' : 'denied'; target.by = who.id }
      }
      switch (op) {
        case 'open-a': case 'open-b': {
          expire()
          const body = op.at(-1)!
          const live = m.versions.filter(v => v.state === 'pending' || (v.state === 'approved' && !v.claimed && m.now < v.opened + 100)).at(-1)
          const { request, rejoined } = store.open({ key: 'deploy', subject: subject(body), origin: 'test', source: { kind: 'script' }, approvers: [ada.id], ttl: 100 })
          assert.equal(rejoined, live?.body === body, `${path.join(' ')} at ${op}`)
          if (rejoined) {
            assert.equal(request.id, live!.id)
            // Asking again gives a waiting request the new deadline. A decided one keeps its own.
            if (live!.state === 'pending') live!.opened = m.now
          }
          else {
            if (live?.state === 'pending') live.state = 'replaced'
            m.versions.push({ id: request.id, body, opened: m.now, state: 'pending', claimed: false, by: null })
          }
          break
        }
        case 'approve-first': case 'approve-last': tap(ada, approve); break
        case 'deny-last': tap(ada, deny); break
        case 'outsider': tap(mallory, approve); break
        case 'removed': tap(ada, approve, []); break
        case 'claim-first': case 'claim-last':
          if (target) {
            const expected = target.state === 'approved' && !target.claimed && m.now < target.opened + 100
            assert.equal(store.claim(target.id, { kind: 'used', at: m.now }), expected, `${path.join(' ')} at ${op}`)
            if (expected) { target.claimed = true; approvedRuns++; assert.equal(target.by, ada.id) }
          }
          break
        case 'wait': clock.now += 60; m.now += 60; break
        case 'withdraw':
          if (last) {
            assert.equal(store.withdraw(last.id, 'withdrawn'), last.state === 'pending')
            if (last.state === 'pending') last.state = 'withdrawn'
          }
          break
        case 'stop':
          if (last) {
            store.stop(last.id)
            if (last.state === 'pending') last.state = 'withdrawn'
            else if (last.state === 'approved') last.claimed = true
          }
      }
      expire(); store.expire()
      for (const v of m.versions) assert.equal(store.get(v.id)!.state, v.state, `${path.join(' ')} after ${op}`)
      assert.ok(m.versions.filter(v => v.state === 'pending').length <= 1)
    }
    store.close()
    sequences++
  }
  const depth = Number(process.env.RELAY_MODEL_DEPTH ?? 4)
  const grow = (path: Array<typeof ops[number]>) => {
    if (path.length === depth) return walk(path)
    for (const op of ops) grow([...path, op])
  }
  // Every useful history starts with a request.
  for (const op of ['open-a', 'open-b'] as const) grow([op])
  assert.equal(sequences, 2 * ops.length ** (depth - 1))
  assert.ok(approvedRuns > 0, 'the model must reach a real approval')
})

test('asking again gives a waiting request the new deadline, and polling Smithers does not', () => {
  const { clock, store } = fresh()
  const ask = (key: string, ttl: number, source: Request['source']) => store.open({ key, subject: subject('a'), origin: 'test', source, approvers: [ada.id], ttl }).request
  const smithers = { kind: 'smithers', dir: '/work', runId: 'run-1', payload: null } as const
  ask('script', 1000, { kind: 'script' }); ask('smithers', 1000, smithers)
  clock.now += 500
  assert.equal(ask('script', 200, { kind: 'script' }).expiresAt, clock.now + 200)
  assert.equal(ask('smithers', 1000, smithers).expiresAt, clock.now + 500)
})

test('a random history of 400 steps never gives one approval to two callers', () => {
  let seed = Number(process.env.RELAY_SEED ?? 20261228)
  const random = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n }
  for (let run = 0; run < 40; run++) {
    const { clock, store, open } = fresh()
    const all: Request[] = []
    const used = new Map<string, number>()
    for (let i = 0; i < 400; i++) {
      const pick = all[random(all.length || 1)]
      switch (random(6)) {
        case 0: all.push(open(String(random(4)))); break
        case 1: if (pick) store.decide(pick.id, pick.digest, ada, random(2) ? approve : deny, [ada.id]); break
        case 2: if (pick) store.decide(pick.id, pick.digest, mallory, approve, [ada.id, mallory.id]); break
        case 3: clock.now += random(40); break
        case 4: case 5: if (pick && store.claim(pick.id, { kind: 'used', at: clock.now })) {
          used.set(pick.id, (used.get(pick.id) ?? 0) + 1)
          const r = store.get(pick.id)!
          assert.equal(r.decision!.by.id, ada.id)
          assert.ok(clock.now < r.expiresAt)
        }
      }
    }
    for (const [id, n] of used) assert.equal(n, 1, `request ${id}, seed ${seed}`)
    store.close()
  }
})

test('a button for other content, a short prefix and an unknown choice are all refused', () => {
  const { store, open } = fresh()
  const r = open('a')
  assert.equal(store.decide(r.id, '0'.repeat(16), ada, approve, [ada.id]).kind, 'wrong-version')
  assert.equal(store.decide(r.id, r.digest.slice(0, 4), ada, approve, [ada.id]).kind, 'wrong-version')
  assert.equal(store.decide(r.id, r.digest, ada, { kind: 'approve', choice: 'prod' }, [ada.id]).kind, 'wrong-version')
  assert.equal(store.decide('nope', r.digest, ada, approve, [ada.id]).kind, 'unknown')
  assert.equal(store.get(r.id)!.state, 'pending')
})

test('one lease holder at a time, and an expired or abandoned lease can be taken', () => {
  const { clock, store } = fresh()
  const a = `${process.pid}:a`, b = `${process.pid}:b`
  assert.ok(store.lease(a, 50))
  assert.ok(!store.lease(b, 50))
  store.release(b)
  assert.ok(!store.lease(b, 50), 'only the holder can release')
  clock.now += 51
  assert.ok(store.lease(b, 50))
  assert.ok(!store.lease(a, 50))
  store.release(b)
  const gone = spawnSync(process.execPath, ['-e', '']).pid
  assert.ok(store.lease(`${gone}:killed`, 50))
  assert.ok(store.lease(a, 50), 'a dead holder does not block anyone')
})

test('a card that still says waiting or running is redrawn, however long nobody looked', () => {
  const { clock, store, open } = fresh()
  const late = open('a')
  store.delivered({ requestId: late.id, channel: 'telegram', place: '1', message: '1', shown: '["pending",1]' })
  clock.now += 100
  const long = open('b')
  store.decide(long.id, long.digest, ada, approve, [ada.id])
  store.claim(long.id, { kind: 'running', at: clock.now, pid: 1 })
  store.delivered({ requestId: long.id, channel: 'telegram', place: '1', message: '2', shown: '["approved",1,{},null,{"kind":"running"}]' })
  const done = open('c')
  store.withdraw(done.id, 'withdrawn')
  store.delivered({ requestId: done.id, channel: 'telegram', place: '1', message: '3', shown: '["withdrawn",1]' })
  clock.now += 7 * 864e5
  store.expire()
  assert.deepEqual(store.active().map(r => r.id), [late.id, long.id])
})

test('a card found after a crash is remembered once and marked for redrawing', () => {
  const { store, open } = fresh()
  const r = open('a')
  store.adopt(r.id, 'telegram', '777', '9')
  store.adopt(r.id, 'telegram', '777', '9')
  store.adopt('nope', 'telegram', '777', '10')
  assert.deepEqual(store.deliveries(r.id).map(d => [d.message, d.shown]), [['9', '']])
})

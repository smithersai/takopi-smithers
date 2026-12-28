// Moves cards and taps between the store and one chat service. Any waiting script can do this work. A lease in the
// store makes sure only one of them does, and another takes over when it stops.
import { randomUUID } from 'node:crypto'
import { card, decodeAction, fingerprint, refusal, unused } from './card.ts'
import { ChannelError, type Channel, type Incoming } from './channel.ts'
import { alive, type Request, type Store } from './store.ts'
import { clip, duration, safeText } from './text.ts'

export interface EngineOptions {
  store: Store
  channel: Channel
  approvers: () => readonly string[]
  /** One line for the person watching the terminal. Never contains a token. */
  say: (line: string) => void
  tickMs?: number
  leaseMs?: number
}

const sleep = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  if (signal.aborted) return resolve()
  const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
  const timer = setTimeout(done, ms)
  signal.addEventListener('abort', done, { once: true })
})

export class Engine {
  private readonly o: Required<EngineOptions>
  private readonly owner = `${process.pid}:${randomUUID()}`
  private readonly waitUntil = new Map<string, number>()
  private readonly failures = new Map<string, number>()
  private lastSaid = ''
  /** Set when the chat service has refused in a way that retrying cannot fix. */
  fatal: ChannelError | null = null
  /** Cards the service refused, and the state it refused. One bad card must not stop the others, and a new state is tried again. */
  private readonly rejected = new Map<string, { error: ChannelError; shown: string }>()

  constructor(o: EngineOptions) {
    this.o = { tickMs: 250, leaseMs: 45_000, ...o }
  }

  private say(line: string): void {
    if (line !== this.lastSaid) this.o.say(line)
    this.lastSaid = line
  }

  /** Runs until aborted. Finishes drawing the cards it knows about before it gives up the lease. */
  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted && !this.fatal) {
      try {
        if (this.o.store.lease(this.owner, this.o.leaseMs)) await this.drive(signal)
        else await sleep(this.o.tickMs * 2, signal)
      } catch (error) { this.stopFor(error) }
    }
  }

  private async drive(signal: AbortSignal): Promise<void> {
    const stop = new AbortController()
    const inner = AbortSignal.any([signal, stop.signal])
    // A slow upload can outlast the lease, so it is renewed on its own clock. A process that was suspended may find that
    // another one took over, and must stop before it touches the chat again.
    const beat = setInterval(() => {
      try { if (this.o.store.lease(this.owner, this.o.leaseMs)) return } catch {}
      stop.abort()
    }, this.o.leaseMs / 3)
    const receiving = this.receive(inner).catch(error => { this.stopFor(error) }).finally(() => stop.abort())
    try {
      while (!inner.aborted) {
        if (!this.o.store.lease(this.owner, this.o.leaseMs)) return
        await this.reconcile()
        await sleep(this.o.tickMs, inner)
      }
    } finally {
      stop.abort()
      await receiving
      try {
        for (let i = 0; i < 4 && !this.fatal && this.o.store.lease(this.owner, this.o.leaseMs); i++) {
          if (i) await new Promise(done => setTimeout(done, 400 * i))
          await this.reconcile(true)
          if (!this.failures.size) break
        }
      } finally {
        clearInterval(beat)
        this.o.store.release(this.owner)
      }
    }
  }

  private stopFor(error: unknown): void {
    if (error instanceof ChannelError && error.kind === 'permanent') this.fatal = error
    else this.fatal = new ChannelError('permanent', error instanceof Error ? error.message : String(error))
  }

  private async receive(signal: AbortSignal): Promise<void> {
    let failed = 0
    while (!signal.aborted) {
      try {
        await this.o.channel.receive(async u => { failed = 0; await this.incoming(u) }, signal)
        failed = 0
      } catch (error) {
        if (signal.aborted) return
        if (!(error instanceof ChannelError) || error.kind === 'permanent') throw error
        // One dropped connection is ordinary when a request is held open for this long.
        if (++failed > 1) this.say(`${error.message} Retrying.`)
        await sleep(error.retryAfter ?? Math.min(30_000, 500 * 2 ** Math.min(failed, 6)) * (0.75 + Math.random() / 2), signal)
      }
    }
  }

  async incoming(u: Incoming): Promise<void> {
    const { store, channel } = this.o
    if (u.kind === 'reply') {
      const request = store.requestFor(channel.name, u.place, u.to)
      if (!request) return
      const text = clip(u.text.trim(), 1000)
      if (!text) return
      const result = store.annotate(request.id, u.actor, text, this.o.approvers())
      await u.reply({
        noted: 'Note saved. It will go with your decision. Nothing is decided until you tap a button.',
        forbidden: refusal.forbidden,
        closed: 'This request is already closed. The note was not saved.',
        unknown: refusal.unknown,
      }[result])
      return
    }
    const tap = decodeAction(u.data)
    if (!tap) return
    const before = store.get(tap.id)
    if (before && u.message) store.adopt(tap.id, channel.name, u.place, u.message)
    const choice = tap.action.startsWith('c') ? before?.subject.choices[Number(tap.action.slice(1))] ?? '' : null
    const result = store.decide(tap.id, tap.seen, u.actor, tap.action === 'd' ? { kind: 'deny' } : { kind: 'approve', choice }, this.o.approvers())
    switch (result.kind) {
      case 'decided':
        return u.reply(result.request.state === 'denied' ? 'Denied. Nothing will run.' : 'Approved.', false)
      case 'already': {
        const { state, decision } = result.request
        const mine = decision?.by.id === u.actor.id
        if (unused(result.request, store.now())) return u.reply('This approval was not used in time. Nothing ran.', true)
        return u.reply(decision
          ? `Already ${state} by ${mine ? 'you' : decision.by.name}. Nothing changed.`
          : state === 'replaced' ? refusal['wrong-version'] : 'This request is already closed. Nothing changed.', !mine)
      }
      default:
        return u.reply(refusal[result.kind], true)
    }
  }

  /** Sends missing cards and redraws the ones that no longer match the store. */
  async reconcile(force = false): Promise<void> {
    const { store } = this.o
    store.expire()
    for (const r of store.active()) {
      const now = store.now()
      if (this.rejected.get(r.id)?.shown === fingerprint(r, now) || (!force && (this.waitUntil.get(r.id) ?? 0) > now)) continue
      const o = r.outcome
      if (r.state === 'pending' && r.source.kind === 'claude' && !alive(r.source.pid)) store.withdraw(r.id, 'withdrawn')
      if (o?.kind === 'running' && !alive(o.pid)) store.finish(r.id, { kind: 'lost', at: now })
      try {
        await this.draw(store.get(r.id)!)
        this.failures.delete(r.id)
        this.waitUntil.delete(r.id)
      } catch (error) {
        if (!(error instanceof ChannelError)) throw error
        if (error.kind === 'permanent') { this.fatal = error; return }
        if (error.kind === 'rejected') { this.rejected.set(r.id, { error, shown: fingerprint(store.get(r.id)!, now) }); this.say(error.message); continue }
        const n = (this.failures.get(r.id) ?? 0) + 1
        this.failures.set(r.id, n)
        this.waitUntil.set(r.id, now + (error.retryAfter ?? Math.min(30_000, 500 * 2 ** Math.min(n, 6))))
        this.say(`${error.message} Retrying.`)
      }
    }
  }

  private async draw(r: Request): Promise<void> {
    const { store, channel } = this.o
    // A card that someone deleted is gone. A request that still waits then gets a new one.
    const mine = store.deliveries(r.id).filter(d => d.channel === channel.name && d.place === channel.place && !d.dead)
    const want = fingerprint(r, store.now())
    if (!mine.length) {
      // A request that closed before anyone saw it needs no card.
      if (r.state !== 'pending') return
      const message = await channel.send(card(r, channel.limit, store.now()), r)
      store.delivered({ requestId: r.id, channel: channel.name, place: channel.place, message, shown: want })
      return
    }
    for (const d of mine) {
      if (d.shown === want) continue
      try {
        await channel.redraw(card(r, channel.limit, store.now()), r, d.message)
      } catch (error) {
        if (!(error instanceof ChannelError) || error.kind !== 'gone') throw error
        store.bury(channel.name, d.place, d.message)
        continue
      }
      store.delivered({ ...d, shown: want })
      // An edit is silent. A failed run is worth a notification.
      if (d === mine[0] && r.outcome?.kind === 'finished' && r.outcome.exit !== 0) {
        await channel.announce(`Failed: ${safeText(r.subject.title).text}. ${r.outcome.signal ? `Signal ${r.outcome.signal}` : `Exit ${r.outcome.exit}`} after ${duration(r.outcome.ms)}.`, d.message).catch(() => {})
      }
    }
  }

  /** Resolves when the request leaves `pending`, or when the chat service cannot be used at all. */
  async settled(id: string, signal: AbortSignal): Promise<Request> {
    const { store } = this.o
    for (;;) {
      store.expire()
      const r = store.get(id)!
      if (r.state !== 'pending' || signal.aborted) return r
      if (this.fatal) throw this.fatal
      const refused = this.rejected.get(id)
      // A card that is already in the chat still has working buttons.
      if (refused && !store.deliveries(id).some(d => d.channel === this.o.channel.name && d.place === this.o.channel.place && !d.dead)) throw refused.error
      await sleep(this.o.tickMs, signal)
    }
  }
}

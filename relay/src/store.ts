// Durable requests and decisions. Every transition is one SQLite transaction, so a double tap, a redelivered update,
// two waiting scripts or a crash cannot produce a second decision or a second run.
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { digestOf, type Subject } from './subject.ts'

export type State = 'pending' | 'approved' | 'denied' | 'expired' | 'replaced' | 'withdrawn' | 'elsewhere'

/** What happened to an approval after it was given. */
export type Outcome =
  | { kind: 'used'; at: number }
  | { kind: 'changed'; at: number; detail: string }
  /** The person stopped the script in the moment between the tap and the start. */
  | { kind: 'stopped'; at: number }
  | { kind: 'running'; at: number; pid: number }
  | { kind: 'finished'; at: number; ms: number; exit: number | null; signal: string | null }
  | { kind: 'lost'; at: number }
  | { kind: 'refused'; at: number; detail: string }

export interface Actor { id: string; name: string }

export interface Request {
  id: string
  key: string
  digest: string
  subject: Subject
  origin: string
  source: { kind: 'script' } | { kind: 'claude'; pid: number } | { kind: 'smithers'; dir: string; payload: unknown; runId: string }
  /** Approvers allowed on this request. They must also be configured when they tap. */
  approvers: string[]
  createdAt: number
  expiresAt: number
  state: State
  decision: { by: Actor; at: number; choice: string | null } | null
  note: { by: Actor; text: string } | null
  outcome: Outcome | null
  replacedBy: string | null
}

export interface Delivery { requestId: string; channel: string; place: string; message: string; shown: string; dead: boolean }

export type Verdict = { kind: 'approve'; choice: string | null } | { kind: 'deny' }

export type DecideResult =
  | { kind: 'decided'; request: Request }
  | { kind: 'already'; request: Request }
  | { kind: 'expired'; request: Request }
  | { kind: 'wrong-version'; request: Request }
  | { kind: 'forbidden'; request: Request }
  | { kind: 'unknown' }

type Row = Record<string, any>
const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789'
const newId = () => Array.from(randomBytes(10), b => alphabet[b % alphabet.length]).join('')

export const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}

export class Store {
  readonly db: DatabaseSync
  readonly now: () => number

  constructor(path: string, now: () => number = Date.now) {
    this.now = now
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    if (path !== ':memory:') chmodSync(path, 0o600)
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS requests (
        id TEXT PRIMARY KEY, key TEXT NOT NULL, digest TEXT NOT NULL, subject TEXT NOT NULL, origin TEXT NOT NULL,
        source TEXT NOT NULL, approvers TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        state TEXT NOT NULL, decision TEXT, note TEXT, outcome TEXT, replaced_by TEXT
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS one_pending_per_key ON requests(key) WHERE state = 'pending';
      CREATE INDEX IF NOT EXISTS requests_by_time ON requests(created_at);
      CREATE TABLE IF NOT EXISTS deliveries (
        request_id TEXT NOT NULL REFERENCES requests(id), channel TEXT NOT NULL, place TEXT NOT NULL,
        message TEXT NOT NULL, shown TEXT NOT NULL, dead INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (channel, place, message)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS deliveries_by_request ON deliveries(request_id);
      CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, request_id TEXT, kind TEXT NOT NULL, actor TEXT, detail TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT;
    `)
  }

  close(): void { this.db.close() }

  private tx<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const out = run()
      this.db.exec('COMMIT')
      return out
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private log(requestId: string | null, kind: string, actor?: Actor | null, detail?: string): void {
    this.db.prepare('INSERT INTO events(at, request_id, kind, actor, detail) VALUES (?, ?, ?, ?, ?)')
      .run(this.now(), requestId, kind, actor ? JSON.stringify(actor) : null, detail ?? null)
  }

  private read(row: Row): Request {
    const parse = (v: unknown) => v === null ? null : JSON.parse(v as string)
    return {
      id: row.id, key: row.key, digest: row.digest, subject: parse(row.subject), origin: row.origin,
      source: parse(row.source), approvers: parse(row.approvers), createdAt: row.created_at, expiresAt: row.expires_at,
      state: row.state, decision: parse(row.decision), note: parse(row.note), outcome: parse(row.outcome),
      replacedBy: row.replaced_by,
    }
  }

  get(id: string): Request | null {
    const row = this.db.prepare('SELECT * FROM requests WHERE id = ?').get(id) as Row | undefined
    return row ? this.read(row) : null
  }

  list(limit = 50): Request[] {
    return (this.db.prepare('SELECT * FROM requests ORDER BY created_at DESC, rowid DESC LIMIT ?').all(limit) as Row[]).map(r => this.read(r))
  }

  /**
   * Opens a request, or rejoins one that is already waiting for the same content.
   * New content under the same key replaces the older card, so nobody can approve yesterday's plan for today's run.
   */
  open(input: Pick<Request, 'key' | 'subject' | 'origin' | 'source' | 'approvers'> & { ttl: number }): { request: Request; rejoined: boolean } {
    const digest = digestOf(input.subject)
    return this.tx(() => {
      const now = this.now()
      this.expireDue(now)
      const current = this.db.prepare(
        `SELECT * FROM requests WHERE key = ? AND (state = 'pending' OR (state = 'approved' AND outcome IS NULL AND expires_at > ?))
         ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      ).get(input.key, now) as Row | undefined
      if (current && current.digest === digest) {
        // Someone who asks again means the time they just gave. Smithers is polled, so asking again there means nothing.
        if (current.state === 'pending' && input.source.kind !== 'smithers') {
          this.db.prepare('UPDATE requests SET expires_at = ?, source = ? WHERE id = ?').run(now + input.ttl, JSON.stringify(input.source), current.id)
        }
        return { request: this.get(current.id)!, rejoined: true }
      }
      const id = newId()
      if (current?.state === 'pending') {
        this.db.prepare(`UPDATE requests SET state = 'replaced', replaced_by = ? WHERE id = ? AND state = 'pending'`).run(id, current.id)
        this.log(current.id, 'replaced', null, id)
      }
      this.db.prepare(
        `INSERT INTO requests(id, key, digest, subject, origin, source, approvers, created_at, expires_at, state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      ).run(id, input.key, digest, JSON.stringify(input.subject), input.origin, JSON.stringify(input.source),
        JSON.stringify(input.approvers), now, now + input.ttl)
      this.log(id, 'opened')
      return { request: this.get(id)!, rejoined: false }
    })
  }

  /** `seen` is the digest prefix carried by the button. `configured` is the approver list at the time of the tap. */
  decide(id: string, seen: string, actor: Actor, verdict: Verdict, configured: readonly string[]): DecideResult {
    return this.tx((): DecideResult => {
      const now = this.now()
      this.expireDue(now)
      const request = this.get(id)
      if (!request) return { kind: 'unknown' }
      const reject = (kind: 'wrong-version' | 'forbidden' | 'already' | 'expired'): DecideResult => {
        this.log(id, `tap-${kind}`, actor)
        return { kind, request }
      }
      if (!request.approvers.includes(actor.id) || !configured.includes(actor.id)) return reject('forbidden')
      if (seen.length < 8 || !request.digest.startsWith(seen)) return reject('wrong-version')
      if (request.state === 'expired') return reject('expired')
      if (request.state !== 'pending') return reject('already')
      if (verdict.kind === 'approve') {
        const choices = request.subject.choices
        if (choices.length ? verdict.choice === null || !choices.includes(verdict.choice) : verdict.choice !== null) return reject('wrong-version')
      }
      const decision = { by: actor, at: now, choice: verdict.kind === 'approve' ? verdict.choice : null }
      this.db.prepare(`UPDATE requests SET state = ?, decision = ? WHERE id = ? AND state = 'pending'`)
        .run(verdict.kind === 'approve' ? 'approved' : 'denied', JSON.stringify(decision), id)
      this.log(id, verdict.kind === 'approve' ? 'approved' : 'denied', actor, decision.choice ?? undefined)
      return { kind: 'decided', request: this.get(id)! }
    })
  }

  /** A reply to the card. It never decides anything. */
  annotate(id: string, actor: Actor, text: string, configured: readonly string[]): 'noted' | 'forbidden' | 'closed' | 'unknown' {
    return this.tx(() => {
      this.expireDue(this.now())
      const request = this.get(id)
      if (!request) return 'unknown'
      if (!request.approvers.includes(actor.id) || !configured.includes(actor.id)) return 'forbidden'
      if (request.state !== 'pending') return 'closed'
      this.db.prepare('UPDATE requests SET note = ? WHERE id = ?').run(JSON.stringify({ by: actor, text }), id)
      this.log(id, 'note', actor, text)
      return 'noted'
    })
  }

  /** Spends an approval. Exactly one caller gets true. An approval that was not used before its deadline is worthless. */
  claim(id: string, outcome: Outcome): boolean {
    return this.tx(() => {
      const done = this.db.prepare(
        `UPDATE requests SET outcome = ? WHERE id = ? AND state = 'approved' AND outcome IS NULL AND expires_at > ?`,
      ).run(JSON.stringify(outcome), id, this.now()).changes === 1
      this.log(id, done ? outcome.kind : 'claim-refused')
      return done
    })
  }

  /** Records how a claimed run ended. */
  finish(id: string, outcome: Outcome): void {
    this.tx(() => {
      this.db.prepare('UPDATE requests SET outcome = ? WHERE id = ? AND outcome IS NOT NULL').run(JSON.stringify(outcome), id)
      this.log(id, outcome.kind, null, JSON.stringify(outcome))
    })
  }

  /** Records what another system did with a decision it owns. */
  settle(id: string, outcome: Outcome): void {
    this.tx(() => {
      this.db.prepare(`UPDATE requests SET outcome = ? WHERE id = ? AND outcome IS NULL AND state IN ('approved', 'denied')`)
        .run(JSON.stringify(outcome), id)
      this.log(id, outcome.kind, null, JSON.stringify(outcome))
    })
  }

  /** Closes a request nobody is waiting on any more. */
  withdraw(id: string, state: 'withdrawn' | 'elsewhere'): boolean {
    return this.tx(() => {
      const done = this.db.prepare(`UPDATE requests SET state = ? WHERE id = ? AND state = 'pending'`).run(state, id).changes === 1
      if (done) this.log(id, state)
      return done
    })
  }

  /** Ends a request whose script is going away, whether or not a tap got in first. Nothing can start from it afterwards. */
  stop(id: string): void {
    if (!this.withdraw(id, 'withdrawn')) this.claim(id, { kind: 'stopped', at: this.now() })
  }

  /** Decisions on a Smithers project that Smithers has not confirmed yet. */
  undelivered(dir: string): Request[] {
    return (this.db.prepare(
      `SELECT * FROM requests WHERE state IN ('approved', 'denied') AND outcome IS NULL AND source ->> 'dir' = ? ORDER BY created_at, rowid`,
    ).all(dir) as Row[]).map(r => this.read(r))
  }

  pendingFor(dir: string): Request[] {
    return (this.db.prepare(`SELECT * FROM requests WHERE state = 'pending' AND source ->> 'dir' = ?`).all(dir) as Row[]).map(r => this.read(r))
  }

  /** True when this exact wait was already decided or expired here. Asking again would nag about a settled question. */
  answered(key: string, subject: Subject): boolean {
    const row = this.db.prepare('SELECT state, digest FROM requests WHERE key = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(key) as Row | undefined
    return !!row && row.digest === digestOf(subject) && row.state !== 'pending' && row.state !== 'elsewhere'
  }

  private expireDue(now: number): void {
    const due = this.db.prepare(`SELECT id FROM requests WHERE state = 'pending' AND expires_at <= ?`).all(now) as Row[]
    for (const { id } of due) {
      this.db.prepare(`UPDATE requests SET state = 'expired' WHERE id = ?`).run(id)
      this.log(id, 'expired')
    }
  }

  expire(): void {
    const due = this.db.prepare(`SELECT 1 FROM requests WHERE state = 'pending' AND expires_at <= ? LIMIT 1`).get(this.now())
    if (due) this.tx(() => this.expireDue(this.now()))
  }

  // Cards

  deliveries(requestId: string): Delivery[] {
    return (this.db.prepare('SELECT * FROM deliveries WHERE request_id = ? ORDER BY rowid').all(requestId) as Row[]).map(r => ({
      requestId: r.request_id, channel: r.channel, place: r.place, message: r.message, shown: r.shown, dead: r.dead === 1,
    }))
  }

  delivered(d: Omit<Delivery, 'dead'>): void {
    this.db.prepare(
      `INSERT INTO deliveries(request_id, channel, place, message, shown) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(channel, place, message) DO UPDATE SET shown = excluded.shown`,
    ).run(d.requestId, d.channel, d.place, d.message, d.shown)
  }

  /** Remembers a card that was sent just before a crash, so it is updated too. An empty `shown` forces a redraw. */
  adopt(requestId: string, channel: string, place: string, message: string): void {
    this.db.prepare(
      `INSERT INTO deliveries(request_id, channel, place, message, shown)
       SELECT id, ?, ?, ?, '' FROM requests WHERE id = ? ON CONFLICT DO NOTHING`,
    ).run(channel, place, message, requestId)
  }

  bury(channel: string, place: string, message: string): void {
    this.db.prepare('UPDATE deliveries SET dead = 1 WHERE channel = ? AND place = ? AND message = ?').run(channel, place, message)
  }

  requestFor(channel: string, place: string, message: string): Request | null {
    const row = this.db.prepare(
      'SELECT r.* FROM requests r JOIN deliveries d ON d.request_id = r.id WHERE d.channel = ? AND d.place = ? AND d.message = ?',
    ).get(channel, place, message) as Row | undefined
    return row ? this.read(row) : null
  }

  /** Requests whose cards may need drawing: open ones, recent ones, and any whose card still says it is waiting or running. */
  active(): Request[] {
    return (this.db.prepare(
      `SELECT * FROM requests WHERE state = 'pending' OR created_at > ? OR expires_at > ? OR id IN (
         SELECT request_id FROM deliveries WHERE dead = 0 AND (shown = '' OR shown LIKE '["pending"%' OR shown LIKE '%"kind":"running"%')
       ) ORDER BY created_at, rowid`,
    ).all(this.now() - 48 * 36e5, this.now() - 48 * 36e5) as Row[]).map(r => this.read(r))
  }

  events(requestId?: string): Array<{ at: number; requestId: string | null; kind: string; actor: Actor | null; detail: string | null }> {
    const rows = (requestId
      ? this.db.prepare('SELECT * FROM events WHERE request_id = ? ORDER BY seq').all(requestId)
      : this.db.prepare('SELECT * FROM events ORDER BY seq').all()) as Row[]
    return rows.map(r => ({ at: r.at, requestId: r.request_id, kind: r.kind, actor: r.actor && JSON.parse(r.actor), detail: r.detail }))
  }

  // Shared state

  meta(k: string): string | null {
    return ((this.db.prepare('SELECT v FROM meta WHERE k = ?').get(k) as Row | undefined)?.v as string | undefined) ?? null
  }

  setMeta(k: string, v: string): void {
    this.db.prepare('INSERT INTO meta(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, v)
  }

  /** One process at a time talks to the chat service. `owner` starts with its process id. Returns true when it holds the lease. */
  lease(owner: string, ttl: number): boolean {
    return this.tx(() => {
      const now = this.now()
      const held = JSON.parse(this.meta('driver') ?? 'null') as { owner: string; until: number } | null
      // A holder that was killed cannot release its lease. All holders run on this machine, so its process id settles it.
      if (held && held.owner !== owner && held.until > now && alive(Number(held.owner.split(':')[0]))) return false
      this.setMeta('driver', JSON.stringify({ owner, until: now + ttl }))
      return true
    })
  }

  release(owner: string): void {
    this.tx(() => {
      const held = JSON.parse(this.meta('driver') ?? 'null') as { owner: string } | null
      if (held?.owner === owner) this.setMeta('driver', 'null')
    })
  }
}

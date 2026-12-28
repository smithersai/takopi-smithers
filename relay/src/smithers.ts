// Sends a Smithers project's waiting approvals to chat and hands each decision back unchanged.
// Relay adds no authority of its own. Smithers checks the payload again and may refuse it.
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { hostname } from 'node:os'
import type { Request, Store } from './store.ts'
import { digestOf, type Subject } from './subject.ts'
import { isPlain } from './text.ts'

export interface Waiting { runId: string; flowId: string; question: string; approval: any; waits: any[] }

export interface SmithersOptions {
  store: Store
  dir: string
  ttl: number
  every: number
  approvers: () => string[]
  say: (line: string) => void
  /** Replaced in tests. */
  exec?: (args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>
}

const object = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v)

export function parseWaiting(stdout: string): Waiting[] {
  const parsed: unknown = JSON.parse(stdout)
  const rows = Array.isArray(parsed) ? parsed : object(parsed) && Array.isArray(parsed.items) ? parsed.items : null
  if (!rows) throw new Error('approvals list did not return a list')
  return rows.filter(object).filter(r => typeof r.runId === 'string').map(r => ({
    runId: r.runId, flowId: String(r.flowId ?? 'flow'), question: typeof r.question === 'string' ? r.question : '',
    approval: object(r.approval) ? r.approval : null, waits: Array.isArray(r.waits) ? r.waits : [],
  }))
}

type Answer = { via: 'approval' } | { via: 'signal'; name: string; kind: 'confirm' | 'select' }

/** How this wait can be answered with buttons, or null when it needs a terminal. */
export function answerable(w: Waiting): { answer: Answer; choices: string[] } | null {
  const waits = w.waits.filter(object)
  const only = waits.length === 1 ? waits[0]! : null
  const request = only && object(only.request) ? only.request : null
  if (only && request) {
    const name = only.name ?? request.name
    if (typeof name !== 'string') return null
    if (request.kind === 'confirm') return { answer: { via: 'signal', name, kind: 'confirm' }, choices: [] }
    const options = request.options
    if (request.kind === 'select' && Array.isArray(options) && options.length > 0 && options.length <= 8 && options.every((o: unknown) => typeof o === 'string' && o.length <= 60 && isPlain(o))) {
      return { answer: { via: 'signal', name, kind: 'select' }, choices: options }
    }
    return null
  }
  if (waits.length > 1) return null
  return object(w.approval?.target) ? { answer: { via: 'approval' }, choices: [] } : null
}

export class Smithers {
  private readonly o: SmithersOptions
  private readonly dir: string
  private readonly unsupported = new Set<string>()
  private lastError = ''

  constructor(o: SmithersOptions) { this.o = o; this.dir = resolve(o.dir) }

  private exec(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    if (this.o.exec) return this.o.exec(args)
    const local = join(this.dir, 'node_modules', '.bin', 'smthrs')
    return new Promise(done => execFile(existsSync(local) ? local : 'smthrs', args, { cwd: this.dir, timeout: 60_000, maxBuffer: 1 << 26 }, (error, stdout, stderr) => {
      const code = error ? typeof error.code === 'number' ? error.code : error.code as unknown === 'ENOENT' ? 127 : 1 : 0
      done({ code, stdout: String(stdout), stderr: String(stderr) })
    }))
  }

  private subject(w: Waiting, choices: string[]): Subject {
    const target = w.approval?.target
    const detail: string[] = []
    if (object(target?.envelope)) {
      const e = target.envelope
      if (e.capabilities?.length) detail.push(`Grants: ${e.capabilities.join(', ')}`)
      if (e.flows?.length) detail.push(`May start: ${e.flows.join(', ')}`)
      if (object(e.budget) && Object.keys(e.budget).length) detail.push(`Budget: ${JSON.stringify(e.budget)}`)
    }
    if (w.approval?.scope) detail.push(`Lasts for: ${w.approval.scope}`)
    const first = w.waits[0]
    if (first?.attempt > 1) detail.push(`Asked ${first.attempt} times`)
    const question = w.question || (target ? `Approve ${target.requestId ?? w.flowId}` : `${w.flowId} is waiting`)
    const line = question.replace(/\s+/g, ' ').trim()
    const title = line.length <= 150 ? line : `${w.flowId} is waiting for you`
    return {
      title, body: [...(title === line ? [] : [question]), `Flow: ${w.flowId}`, `Run: ${w.runId}`, ...detail].join('\n'),
      files: [], command: null, git: null, choices,
      // Everything Smithers pinned, so a changed gate becomes a new version here as well.
      external: JSON.stringify([target ?? null, w.approval?.scope ?? null, w.waits]),
    }
  }

  async run(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        await this.tick()
        this.lastError = ''
      } catch (error) {
        const line = error instanceof Error ? error.message : String(error)
        if (line !== this.lastError) this.o.say(`Smithers in ${this.dir}: ${line}. Retrying.`)
        this.lastError = line
      }
      await new Promise<void>(done => {
        const timer = setTimeout(done, this.o.every)
        signal.addEventListener('abort', () => { clearTimeout(timer); done() }, { once: true })
      })
    }
  }

  async tick(): Promise<void> {
    const { store } = this.o
    const listed = await this.exec(['approvals', 'list', '--json'])
    if (listed.code !== 0) throw new Error(listed.code === 127 ? 'smthrs is not installed there' : `approvals list failed: ${reason(listed)}`)
    const waiting = parseWaiting(listed.stdout).map(w => {
      const how = answerable(w)
      return { w, how, key: JSON.stringify(['smithers', this.dir, w.runId, w.approval?.target?.requestId ?? w.waits[0]?.name ?? '']), subject: how && this.subject(w, how.choices) }
    })
    const openNow = new Set(waiting.filter(x => x.subject).map(x => digestOf(x.subject!)))
    // A decision that could not be delivered must not hide the other waiting runs.
    let undelivered: unknown = null
    for (const r of store.undelivered(this.dir)) {
      try { await this.deliver(r, openNow.has(r.digest)) } catch (error) { undelivered = error }
    }
    const seen = new Set<string>()
    for (const { w, how, key, subject } of waiting) {
      if (!how || !subject) {
        if (!this.unsupported.has(key)) this.o.say(`run ${w.runId} asks a question that needs typing: ${w.question || w.flowId}. Answer it with smthrs.`)
        this.unsupported.add(key)
        continue
      }
      seen.add(key)
      if (store.answered(key, subject)) continue
      store.open({
        key, subject, origin: `${basename(this.dir)} on ${hostname()}`, approvers: this.o.approvers(), ttl: this.o.ttl,
        source: { kind: 'smithers', dir: this.dir, runId: w.runId, payload: { approval: w.approval, answer: how.answer } },
      })
    }
    for (const r of store.pendingFor(this.dir)) if (!seen.has(r.key)) store.withdraw(r.id, 'elsewhere')
    if (undelivered) throw undelivered
  }

  private async deliver(r: Request, stillOpen: boolean): Promise<void> {
    if (r.source.kind !== 'smithers') return
    const { approval, answer } = r.source.payload as { approval: any; answer: Answer }
    const yes = r.state === 'approved'
    const args = answer.via === 'approval'
      ? ['approvals', yes ? 'approve' : 'deny', JSON.stringify(approval), ...(yes && approval.scope ? ['--scope', approval.scope] : []), '--json']
      : ['runs', 'signal', r.source.runId, JSON.stringify({ name: answer.name, payload: answer.kind === 'select' ? r.decision!.choice : yes }), '--json']
    if (answer.via === 'signal' && answer.kind === 'select' && !yes) {
      this.o.store.settle(r.id, { kind: 'refused', at: this.o.store.now(), detail: 'Smithers has no way to refuse a choice. The run is still waiting. Cancel it with smthrs runs cancel.' })
      return
    }
    if (answer.via === 'signal') {
      // A signal has no idempotency key, and a repeated one could answer the run's next question. It is sent only while
      // this exact question is still open.
      const { store } = this.o
      if (!stillOpen) {
        return store.settle(r.id, store.meta(`sent.${r.id}`)
          ? { kind: 'refused', at: store.now(), detail: 'Relay sent the answer and the question closed, but Smithers never confirmed which answer it took. Check the run.' }
          : { kind: 'refused', at: store.now(), detail: 'The question was already settled in Smithers.' })
      }
      store.setMeta(`sent.${r.id}`, '1')
    }
    const done = await this.exec(args)
    const at = this.o.store.now()
    if (done.code === 0) return this.o.store.settle(r.id, { kind: 'used', at })
    const why = reason(done)
    // The payload carries its own idempotency key, so repeating it after an outage is safe. A refusal is final.
    if (/Unauthorized|AlreadyResolved|Mismatch|PlanDenied|NotFound|InvalidInput|UsageError|NoMatchingWait|VALIDATION/i.test(why)) {
      return this.o.store.settle(r.id, { kind: 'refused', at, detail: why })
    }
    throw new Error(`the decision on run ${r.source.runId} was not delivered: ${why}`)
  }
}

function reason(r: { stdout: string; stderr: string; code: number }): string {
  for (const text of [r.stdout, r.stderr]) {
    try {
      const j = JSON.parse(text)
      if (j.code || j.message) return [j.code, j.message].filter(Boolean).join(': ').slice(0, 300)
    } catch {}
  }
  return (r.stderr.trim().split('\n').pop() || r.stdout.trim().split('\n').pop() || `exit ${r.code}`).slice(0, 300)
}

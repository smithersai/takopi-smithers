// A small Bot API server. It keeps the rules Relay depends on: one reader at a time, updates stay until confirmed,
// callback data is at most 64 bytes, and text is at most 4,096 characters after the markup is removed.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

export const TOKEN = '123456789:AAEexampleexampleexampleexampleexamp'
export interface Sent { id: number; text: string; html: string; buttons: Array<{ text: string; callback_data: string }>; replyTo?: number; edits: number; document?: string }

export class FakeTelegram {
  messages: Sent[] = []
  answers: Array<{ text: string; show_alert: boolean }> = []
  calls: string[] = []
  updates: Array<{ update_id: number }> = []
  /** Queued replies that override the next call to a method. */
  faults: Array<{ method: string; status: number; body: any }> = []
  maxReaders = 0
  /** Takes the next card but never answers, as if the network died right after Telegram accepted it. */
  swallowNextSend = false
  private readers = 0
  private next = 100
  private update = 5000
  private wake = new Set<() => void>()
  private server!: Server
  url = ''

  async start(): Promise<this> {
    this.server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      const raw = Buffer.concat(chunks)
      const method = req.url!.split('/').pop()!
      const reply = (status: number, body: any) => { if (!res.destroyed) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) } }
      if (!req.url!.startsWith(`/bot${TOKEN}/`)) return reply(401, { ok: false, error_code: 401, description: 'Unauthorized' })
      this.calls.push(method)
      const i = this.faults.findIndex(f => f.method === method)
      if (i >= 0) { const [f] = this.faults.splice(i, 1); return reply(f!.status, f!.body) }
      const multipart = req.headers['content-type']?.startsWith('multipart/')
      const body = multipart ? {} : JSON.parse(raw.toString() || '{}')
      const ok = (result: any) => reply(200, { ok: true, result })
      const bad = (description: string) => reply(400, { ok: false, error_code: 400, description })
      switch (method) {
        case 'getMe': return ok({ id: 123456789, is_bot: true, username: 'relay_test_bot' })
        case 'getWebhookInfo': return ok({ url: '' })
        case 'getChat': return ok({ id: Number(body.chat_id), title: 'Deploys' })
        case 'sendDocument': {
          const text = raw.toString('utf8')
          const m: Sent = { id: this.next++, text: '', html: '', buttons: [], edits: 0, document: text }
          this.messages.push(m)
          return ok({ message_id: m.id })
        }
        case 'sendMessage': case 'editMessageText': {
          const text = strip(body.text)
          if (text === null) return bad("Bad Request: can't parse entities")
          if (!text || text.length > 4096) return bad('Bad Request: message is too long')
          const buttons = (body.reply_markup?.inline_keyboard ?? []).flat()
          if (buttons.some((b: any) => Buffer.byteLength(b.callback_data) > 64)) return bad('Bad Request: BUTTON_DATA_INVALID')
          if (method === 'editMessageText') {
            const m = this.messages.find(x => x.id === body.message_id)
            if (!m) return bad('Bad Request: message to edit not found')
            if (m.html === body.text) return bad('Bad Request: message is not modified')
            Object.assign(m, { html: body.text, text, buttons, edits: m.edits + 1 })
            return ok({ message_id: m.id })
          }
          const m: Sent = { id: this.next++, html: body.text, text, buttons, edits: 0, ...(body.reply_parameters ? { replyTo: body.reply_parameters.message_id } : {}) }
          this.messages.push(m)
          if (this.swallowNextSend) { this.swallowNextSend = false; return }
          return ok({ message_id: m.id })
        }
        case 'answerCallbackQuery': this.answers.push(body); return ok(true)
        case 'getUpdates': {
          if (this.readers) return reply(409, { ok: false, error_code: 409, description: 'Conflict: terminated by other getUpdates request; make sure that only one bot instance is running' })
          this.readers++
          this.maxReaders = Math.max(this.maxReaders, this.readers)
          let gone = false
          const until = Date.now() + body.timeout * 1000
          await new Promise<void>(done => {
            const check = () => {
              this.updates = this.updates.filter(u => u.update_id >= body.offset)
              if (gone || this.updates.length || Date.now() >= until) { this.wake.delete(check); clearInterval(timer); done() }
            }
            const timer = setInterval(check, 20)
            res.on('close', () => { gone = true; check() })
            this.wake.add(check)
            check()
          })
          this.readers--
          return ok(this.updates.slice(0, 100))
        }
        default: return bad(`unknown method ${method}`)
      }
    })
    await new Promise<void>(done => this.server.listen(0, '127.0.0.1', done))
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
    return this
  }

  push(u: any): void {
    this.updates.push({ update_id: this.update++, ...u })
    for (const w of this.wake) w()
  }

  tap(m: Sent, label: RegExp, from = 42, data?: string): void {
    const button = m.buttons.find(b => label.test(b.text))
    if (!button && !data) throw new Error(`no button ${label} on: ${m.text}`)
    this.push({ callback_query: { id: String(this.update), from: { id: from, first_name: from === 42 ? 'Ada' : 'Mallory' }, data: data ?? button!.callback_data, message: { message_id: m.id, chat: { id: 777 } } } })
  }

  replyTo(m: Sent, text: string, from = 42): void {
    // Nobody writes a reply before the program that sent the card has heard that it arrived.
    setTimeout(() => this.push({ message: { message_id: this.next++, from: { id: from, first_name: 'Ada' }, chat: { id: 777 }, text, reply_to_message: { message_id: m.id } } }), 300)
  }

  async card(match: RegExp, ms = 8000): Promise<Sent> {
    return until(() => this.messages.find(m => match.test(m.text)), ms, `a card matching ${match}; have ${JSON.stringify(this.messages.map(m => m.text.slice(0, 120)))}`)
  }

  async stop(): Promise<void> { this.server.closeAllConnections(); await new Promise(done => this.server.close(done)) }
}

/** Removes Telegram HTML the way the service does, or returns null when the markup is not valid. */
export function strip(html: string): string | null {
  const open: string[] = []
  let bad = false
  const text = html.replace(/<(\/?)([a-z]+)>/g, (_, close, tag) => {
    if (!['b', 'pre', 'code'].includes(tag)) bad = true
    if (close) { if (open.pop() !== tag) bad = true } else open.push(tag)
    return ''
  })
  if (bad || open.length || /[<>]/.test(text) || /&(?!(?:amp|lt|gt|quot);)/.test(text)) return null
  return text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&')
}

export async function until<T>(get: () => T | undefined | null | false, ms = 8000, what = 'the condition'): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = get()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise(done => setTimeout(done, 15))
  }
}

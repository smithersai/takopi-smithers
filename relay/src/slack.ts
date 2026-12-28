import { encodeAction, type Card } from './card.ts'
import { ChannelError, type Channel, type Incoming, type Paired } from './channel.ts'
import type { Request } from './store.ts'
import { clip } from './text.ts'

const escape = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function slackBlocks(c: Card, r: Request): any[] {
  const plain = (text: string) => ({ type: 'plain_text', text, emoji: false })
  return [
    { type: 'section', text: plain(clip(`${c.mark} ${c.status}`, 3000)) },
    { type: 'header', text: plain(clip(c.title, 150)) },
    ...(c.runs ? [{ type: 'section', text: plain(clip(`Runs: ${c.runs}`, 3000)) }] : []),
    // Preformatted rich text is never parsed for links, mentions or markdown.
    ...(c.content ? [{ type: 'rich_text', elements: [{ type: 'rich_text_preformatted', elements: [{ type: 'text', text: c.content }] }] }] : []),
    { type: 'section', text: plain(clip(c.facts.join('\n'), 3000)) },
    ...(c.warnings.length ? [{ type: 'section', text: plain(clip(c.warnings.map(w => `⚠️ ${w}`).join('\n'), 3000)) }] : []),
    ...(c.buttons.length ? [{
      type: 'actions',
      elements: c.buttons.map(b => ({
        type: 'button', action_id: `relay_${b.action}`, value: encodeAction(b.action, r), text: plain(clip(b.label, 75)),
        ...(b.tone === 'yes' ? { style: 'primary' } : b.tone === 'no' ? { style: 'danger' } : {}),
      })),
    }] : []),
  ]
}

export interface SlackOptions {
  botToken: string
  appToken: string
  channel: string
  api?: string
  /** How long one connection is trusted before a fresh one takes over. */
  renewMs?: number
}

/** Socket Mode, so no public address is needed. */
export class Slack implements Channel {
  readonly name = 'slack'
  readonly place: string
  readonly limit = 3600
  private readonly o: Required<SlackOptions>

  constructor(o: SlackOptions) {
    this.o = { api: 'https://slack.com/api', renewMs: 10 * 60_000, ...o }
    this.place = o.channel
  }

  async call<T = any>(method: string, body: Record<string, unknown>, token = this.o.botToken, form = false): Promise<T> {
    let response: Response
    let answer: any
    try {
      response = await fetch(`${this.o.api}/${method}`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15_000),
        headers: { authorization: `Bearer ${token}`, 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json; charset=utf-8' },
        body: form ? new URLSearchParams(body as Record<string, string>).toString() : JSON.stringify(body),
      })
      if (response.status === 429) throw new ChannelError('retry', 'Slack asked Relay to slow down.', Number(response.headers.get('retry-after') ?? 5) * 1000)
      if (response.status >= 500) throw new ChannelError('retry', `Slack is failing (HTTP ${response.status}).`)
      answer = await response.json()
    } catch (error) {
      if (error instanceof ChannelError) throw error
      throw new ChannelError('retry', `Slack did not answer ${method}.`)
    }
    if (answer?.ok === true) return answer
    const why = String(answer?.error ?? `HTTP ${response.status}`)
    if (['internal_error', 'service_unavailable', 'fatal_error', 'request_timeout', 'ratelimited'].includes(why)) throw new ChannelError('retry', `Slack is failing (${why}).`)
    if (['message_not_found', 'cant_update_message', 'edit_window_closed'].includes(why)) throw new ChannelError('gone', why)
    if (['invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive'].includes(why)) throw new ChannelError('permanent', 'Slack rejected a token. Run workroom-relay init again.')
    if (why === 'not_in_channel' || why === 'channel_not_found') throw new ChannelError('rejected', `Slack cannot post in ${this.place}. Invite the Relay app to that channel.`)
    if (why === 'missing_scope') throw new ChannelError('permanent', `The Slack app is missing the ${answer.needed} scope.`)
    throw new ChannelError(method === 'apps.connections.open' ? 'permanent' : 'rejected', `Slack refused ${method}: ${why}`)
  }

  private body(c: Card, r: Request) {
    return { channel: this.place, text: clip(`${c.status}: ${escape(c.title)}`, 3000), blocks: slackBlocks(c, r), unfurl_links: false, unfurl_media: false }
  }

  async send(c: Card, r: Request): Promise<string> {
    if (c.attachment) {
      const bytes = new TextEncoder().encode(c.attachment.text)
      const slot = await this.call('files.getUploadURLExternal', { filename: c.attachment.name, length: String(bytes.length) }, this.o.botToken, true)
      const put = await fetch(slot.upload_url, { method: 'POST', body: bytes, redirect: 'error', signal: AbortSignal.timeout(60_000) }).catch(() => null)
      if (!put?.ok) throw new ChannelError('retry', 'Slack did not accept the attached file.')
      await this.call('files.completeUploadExternal', { files: [{ id: slot.file_id, title: c.attachment.name }], channel_id: this.place })
    }
    return String((await this.call('chat.postMessage', this.body(c, r))).ts)
  }

  async redraw(c: Card, r: Request, message: string): Promise<void> {
    await this.call('chat.update', { ...this.body(c, r), ts: message })
  }

  async announce(text: string, message: string): Promise<void> {
    await this.call('chat.postMessage', { channel: this.place, text: escape(text), thread_ts: message, reply_broadcast: true, unfurl_links: false })
  }

  async receive(handle: (u: Incoming) => Promise<void>, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const { url } = await this.call<{ url: string }>('apps.connections.open', {}, this.o.appToken)
      await this.session(url, async m => {
        const u = await this.incoming(m)
        if (u) await handle(u)
      }, signal)
    }
  }

  private async incoming(m: any): Promise<Incoming | null> {
    if (m.type === 'interactive') return this.tap(m.payload)
    const u = m.type === 'events_api' ? this.threadReply(m.payload?.event) : null
    // A reply event carries only the member id. The card should name a person.
    if (u) u.actor.name = await this.nameOf(u.actor.name)
    return u
  }

  private readonly names = new Map<string, string>()
  private async nameOf(user: string): Promise<string> {
    if (!this.names.has(user)) {
      const found = await this.call('users.info', { user }, this.o.botToken, true).catch(() => null)
      if (!found) return user
      this.names.set(user, found.user?.real_name || found.user?.name || user)
    }
    return this.names.get(user)!
  }

  /** Waits for a person to post `relay <code>` in the channel the app was invited to. */
  async pair(code: string, signal: AbortSignal, other: (u: Incoming) => Promise<void> = async () => {}): Promise<Paired> {
    const stop = new AbortController()
    let found: Paired | null = null
    while (!found) {
      signal.throwIfAborted()
      const { url } = await this.call<{ url: string }>('apps.connections.open', {}, this.o.appToken)
      await this.session(url, async m => {
        const u = await this.incoming(m)
        if (u) await other(u)
        const e = m.type === 'events_api' ? m.payload?.event : null
        if (e?.type !== 'message' || e.subtype || e.bot_id || !e.user || String(e.text).trim() !== `relay ${code}`) return
        found = { place: e.channel, placeName: e.channel, actor: { id: `slack:${e.user}`, name: await this.nameOf(e.user) } }
        stop.abort()
      }, AbortSignal.any([signal, stop.signal]))
    }
    return found
  }

  private session(url: string, handle: (envelope: any) => Promise<void>, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url)
      let ready = false
      let queue: Promise<void> = Promise.resolve()
      const stop = () => { clearInterval(watch); socket.close(); void queue.then(() => resolve()) }
      // A laptop that slept or changed networks can hold a connection that is dead but never closes, and this client
      // cannot see Slack's pings. So a connection is replaced after a jump in the clock, and otherwise on a schedule.
      // The old one stays open for ten seconds, so a tap during the change is not lost.
      const opened = Date.now()
      let ticked = opened
      const watch = setInterval(() => {
        const now = Date.now()
        const slept = now - ticked > 30_000
        ticked = now
        if (!slept && now - opened < this.o.renewMs) return
        clearInterval(watch)
        setTimeout(stop, 10_000).unref()
        resolve()
      }, Math.min(5_000, this.o.renewMs))
      watch.unref()
      const hello = setTimeout(() => { if (!ready) { socket.close(); reject(new ChannelError('retry', 'Slack opened a connection but never said hello.')) } }, 15_000)
      signal.addEventListener('abort', stop, { once: true })
      socket.onmessage = event => {
        let m: any
        try { m = JSON.parse(String(event.data)) } catch { return }
        if (m.type === 'hello') { ready = true; clearTimeout(hello); return }
        if (m.type === 'disconnect') { stop(); return }
        if (!m.envelope_id) return
        queue = queue.then(() => handle(m)).then(
          // Acknowledged only after the decision is on disk. Slack shows an error to the person otherwise.
          () => { if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ envelope_id: m.envelope_id })) },
          reject,
        )
      }
      socket.onerror = () => { clearTimeout(hello); reject(new ChannelError('retry', 'The Slack connection failed.')) }
      socket.onclose = () => {
        clearInterval(watch)
        clearTimeout(hello)
        signal.removeEventListener('abort', stop)
        if (!ready && !signal.aborted) return reject(new ChannelError('retry', 'Slack closed the connection at once.'))
        void queue.then(() => resolve())
      }
    })
  }

  private tap(p: any): Incoming | null {
    const a = p?.actions?.[0]
    if (p?.type !== 'block_actions' || p.channel?.id !== this.place || typeof a?.value !== 'string' || !p.user?.id) return null
    return {
      kind: 'tap', actor: { id: `slack:${p.user.id}`, name: String(p.user.name ?? p.user.id).slice(0, 64) },
      data: a.value, place: this.place, message: String(p.container?.message_ts ?? p.message?.ts ?? ''),
      reply: async (text, alert) => {
        if (alert) await this.call('chat.postEphemeral', { channel: this.place, user: p.user.id, text: escape(text) }).catch(() => {})
      },
    }
  }

  private threadReply(e: any): Incoming | null {
    if (e?.type !== 'message' || e.subtype || e.bot_id || e.channel !== this.place || !e.thread_ts || e.thread_ts === e.ts || !e.user) return null
    return {
      kind: 'reply', actor: { id: `slack:${e.user}`, name: String(e.user) }, text: String(e.text ?? ''), place: this.place, to: String(e.thread_ts),
      reply: async text => { await this.call('chat.postEphemeral', { channel: this.place, user: e.user, text: escape(text), thread_ts: e.thread_ts }).catch(() => {}) },
    }
  }
}

import { encodeAction, type Card } from './card.ts'
import { ChannelError, type Channel, type Incoming, type Paired } from './channel.ts'
import type { Request } from './store.ts'

export const escapeHtml = (t: string): string => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

// Telegram turns paths, commands, mentions and domains into tappable links. A stray tap must never open one of those
// next to Approve, so anything that could become a link is set as code. Times and version numbers stay plain.
const linkable = /[\/@#$]|[\p{L}\p{N}_-]\.\p{L}{2,}|\d+\.\d+\.\d+\.\d+/u
const prose = (t: string): string =>
  t.split(/(\s+)/).map(w => linkable.test(w) ? `<code>${escapeHtml(w)}</code>` : escapeHtml(w)).join('')

export function telegramHtml(c: Card): string {
  return [
    `${c.mark} <b>${prose(c.status)}</b>`,
    '',
    `<b>${prose(c.title)}</b>`,
    ...(c.runs ? [`Runs: <code>${escapeHtml(c.runs)}</code>`] : []),
    // A code block brings its own space below.
    ...(c.content ? ['', `<pre>${escapeHtml(c.content)}</pre>`] : ['']),
    ...c.facts.map(f => {
      const at = f.indexOf(': ')
      return at > 0 && at < 28 ? `${escapeHtml(f.slice(0, at))}: <code>${escapeHtml(f.slice(at + 2))}</code>` : prose(f)
    }),
    ...c.warnings.map(w => `⚠️ ${prose(w)}`),
  ].join('\n')
}

const actor = (from: any) => ({
  id: `telegram:${from.id}`,
  name: String([from.first_name, from.last_name].filter(Boolean).join(' ') || from.username || from.id).slice(0, 64),
})

export interface TelegramUpdate { update_id: number; callback_query?: any; message?: any }

export interface TelegramOptions {
  token: string
  chat: string
  /** Where the read position is kept. */
  offset: { get(): number; set(v: number): void }
  api?: string
  pollSeconds?: number
}

export class Telegram implements Channel {
  readonly name = 'telegram'
  readonly place: string
  readonly limit = 4000
  private readonly o: Required<TelegramOptions>

  constructor(o: TelegramOptions) {
    this.o = { api: 'https://api.telegram.org', pollSeconds: 25, ...o }
    this.place = o.chat
  }

  async call<T = any>(method: string, body: Record<string, unknown> | FormData, signal?: AbortSignal, timeout = 15_000): Promise<T> {
    const limit = AbortSignal.timeout(timeout)
    let response: Response
    let answer: any
    try {
      response = await fetch(`${this.o.api}/bot${this.o.token}/${method}`, {
        method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, limit]) : limit,
        ...(body instanceof FormData ? { body } : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      })
      answer = await response.json()
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      // The request URL holds the token, so the original error never leaves this function.
      throw new ChannelError('retry', `Telegram did not answer ${method}.`)
    }
    if (answer?.ok === true) return answer.result
    const why = String(answer?.description ?? `HTTP ${response.status}`)
    if (response.status === 429) throw new ChannelError('retry', 'Telegram asked Relay to slow down.', (answer?.parameters?.retry_after ?? 5) * 1000)
    if (response.status >= 500) throw new ChannelError('retry', `Telegram is failing (HTTP ${response.status}).`)
    if (response.status === 401 || response.status === 404) throw new ChannelError('permanent', 'Telegram rejected the bot token. Run workroom-relay init again.')
    if (response.status === 409) {
      throw /webhook/i.test(why)
        ? new ChannelError('permanent', 'This bot sends its updates to a webhook, so Relay cannot read taps. Give Relay its own bot.')
        : new ChannelError('retry', 'Another program is reading this bot. Taps may go to it instead. Give Relay its own bot, or use one Relay machine per bot.')
    }
    if (answer?.parameters?.migrate_to_chat_id) throw new ChannelError('permanent', 'Telegram moved this group to a new address. Run workroom-relay init again.')
    if (/not modified/i.test(why)) return undefined as T
    if (/message to edit not found|message can't be edited|MESSAGE_ID_INVALID/i.test(why)) throw new ChannelError('gone', why)
    throw new ChannelError(method === 'getUpdates' ? 'permanent' : 'rejected', `Telegram refused ${method}: ${why}`)
  }

  private keyboard(c: Card, r: Request) {
    const rows = c.buttons.map(b => ({
      text: b.label, callback_data: encodeAction(b.action, r),
      ...(b.tone === 'yes' ? { style: 'success' } : b.tone === 'no' ? { style: 'danger' } : {}),
    }))
    // Choices get a row each. Approve and Deny share one.
    return { inline_keyboard: rows.length === 0 ? [] : r.subject.choices.length ? rows.map(b => [b]) : [rows] }
  }

  async send(c: Card, r: Request): Promise<string> {
    let above: number | undefined
    if (c.attachment) {
      const form = new FormData()
      form.set('chat_id', this.place)
      form.set('disable_notification', 'true')
      form.set('document', new Blob([c.attachment.text], { type: 'text/plain; charset=utf-8' }), c.attachment.name)
      above = (await this.call('sendDocument', form, undefined, 60_000)).message_id
    }
    const sent = await this.call('sendMessage', {
      chat_id: this.place, text: telegramHtml(c), parse_mode: 'HTML', link_preview_options: { is_disabled: true },
      reply_markup: this.keyboard(c, r), ...(above ? { reply_parameters: { message_id: above } } : {}),
    })
    return String(sent.message_id)
  }

  async redraw(c: Card, r: Request, message: string): Promise<void> {
    await this.call('editMessageText', {
      chat_id: this.place, message_id: Number(message), text: telegramHtml(c), parse_mode: 'HTML',
      link_preview_options: { is_disabled: true }, reply_markup: this.keyboard(c, r),
    })
  }

  async announce(text: string, message: string): Promise<void> {
    await this.call('sendMessage', {
      chat_id: this.place, text: prose(text), parse_mode: 'HTML', link_preview_options: { is_disabled: true },
      reply_parameters: { message_id: Number(message), allow_sending_without_reply: true },
    })
  }

  async receive(handle: (u: Incoming) => Promise<void>, signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      const updates = await this.call<TelegramUpdate[]>('getUpdates', {
        offset: this.o.offset.get(), timeout: this.o.pollSeconds, allowed_updates: ['message', 'callback_query'],
      }, signal, (this.o.pollSeconds + 10) * 1000)
      for (const u of updates) {
        const incoming = this.incoming(u)
        if (incoming) await handle(incoming)
        // The position moves only after the update is recorded, so a crash repeats a tap instead of losing it.
        this.o.offset.set(u.update_id + 1)
      }
    }
  }

  /** Waits for `/start <code>`. Nobody else who finds the bot can become an approver. */
  async pair(code: string, signal: AbortSignal, other: (u: Incoming) => Promise<void> = async () => {}): Promise<Paired> {
    for (;;) {
      const updates = await this.call<TelegramUpdate[]>('getUpdates', {
        offset: this.o.offset.get(), timeout: this.o.pollSeconds, allowed_updates: ['message', 'callback_query'],
      }, signal, (this.o.pollSeconds + 10) * 1000)
      for (const u of updates) {
        const incoming = this.incoming(u)
        if (incoming) await other(incoming)
        this.o.offset.set(u.update_id + 1)
        const m = u.message
        const said = typeof m?.text === 'string' ? /^\/start(?:@\w+)?\s+(\S+)\s*$/.exec(m.text)?.[1] : undefined
        if (said === code && m.from?.id && !m.from.is_bot) {
          return { place: String(m.chat.id), placeName: String(m.chat.title ?? 'your private chat'), actor: actor(m.from) }
        }
      }
    }
  }

  private incoming(u: TelegramUpdate): Incoming | null {
    const q = u.callback_query
    // Bot API 10.5 can report a tap without the message it came from. The button data still names the request.
    if (q?.from?.id && typeof q.data === 'string' && (!q.message || String(q.message.chat?.id) === this.place)) {
      return {
        kind: 'tap', actor: actor(q.from), data: q.data, place: this.place, message: q.message ? String(q.message.message_id) : '',
        // An old tap can no longer be answered. The card itself still shows the result.
        reply: async (text, alert) => { await this.call('answerCallbackQuery', { callback_query_id: q.id, text: text.slice(0, 200), show_alert: alert }).catch(() => {}) },
      }
    }
    const m = u.message
    if (m?.from?.id && m.reply_to_message && String(m.chat?.id) === this.place && typeof m.text === 'string') {
      return {
        kind: 'reply', actor: actor(m.from), text: m.text, place: this.place, to: String(m.reply_to_message.message_id),
        reply: async text => { await this.announce(text, String(m.message_id)).catch(() => {}) },
      }
    }
    return null
  }
}

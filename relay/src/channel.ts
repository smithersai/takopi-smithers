import type { Card } from './card.ts'
import type { Actor, Request } from './store.ts'

export type Incoming =
  | { kind: 'tap'; actor: Actor; data: string; place: string; message: string; reply(text: string, alert: boolean): Promise<void> }
  | { kind: 'reply'; actor: Actor; text: string; place: string; to: string; reply(text: string): Promise<void> }

/** A chat service. Delivery, redraw and receipt only. Decisions belong to the store. */
export interface Channel {
  readonly name: string
  /** Where cards go: a Telegram chat id or a Slack channel id. */
  readonly place: string
  /** Characters that fit on one card, everything included. */
  readonly limit: number
  send(card: Card, r: Request): Promise<string>
  redraw(card: Card, r: Request, message: string): Promise<void>
  /** Sends a message that notifies people, under the card. */
  announce(text: string, message: string): Promise<void>
  /** Runs until aborted. Each update is handed over before it is acknowledged where the service allows it. */
  receive(handle: (update: Incoming) => Promise<void>, signal: AbortSignal): Promise<void>
}

export class ChannelError extends Error {
  /** permanent: the connection cannot work. rejected: this one message cannot be sent. gone: the card no longer exists. */
  readonly kind: 'retry' | 'permanent' | 'rejected' | 'gone'
  readonly retryAfter: number | null
  constructor(kind: 'retry' | 'permanent' | 'rejected' | 'gone', message: string, retryAfter: number | null = null) {
    super(message)
    this.name = 'ChannelError'
    this.kind = kind
    this.retryAfter = retryAfter
  }
}

/** The person who proved, with a one-time code, that they are in the chat Relay should use. */
export interface Paired { place: string; placeName: string; actor: Actor }

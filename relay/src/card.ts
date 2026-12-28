// One card, drawn for every channel. The words live here so Telegram, Slack and the terminal always agree.
import { basename } from 'node:path'
import { shortVersion } from './subject.ts'
import type { Actor, Request } from './store.ts'
import { clip, duration, safeText, shellWords } from './text.ts'

export type Button = { label: string; action: string; tone: 'yes' | 'no' | 'plain' }

export interface Card {
  /** First words of the card. Readable without colour or emoji. */
  status: string
  mark: string
  title: string
  /** The exact command line, when Relay starts it. */
  runs: string | null
  /** Preformatted content under review. */
  content: string
  /** Set when the card cannot hold everything. The complete text is attached above the card. */
  attachment: { name: string; text: string } | null
  facts: string[]
  warnings: string[]
  buttons: Button[]
}

const name = (a: Actor) => clip(safeText(a.name).text, 64)
const clock = (at: number) => `${new Date(at).toISOString().slice(11, 16)} UTC`

/** The full reviewed text, exactly as the approver can read it. */
export function fullText(r: Request): string {
  const parts: string[] = []
  if (r.subject.body) parts.push(r.subject.body.replace(/\n+$/, ''))
  for (const f of r.subject.files) {
    if (f.text === undefined) continue
    parts.push(r.subject.files.length > 1 || r.subject.body ? `--- ${f.path}\n${f.text.replace(/\n+$/, '')}` : f.text.replace(/\n+$/, ''))
  }
  return parts.join('\n\n')
}

export const unused = (r: Request, now: number) => r.source.kind !== 'smithers' && r.state === 'approved' && !r.outcome && now >= r.expiresAt

function status(r: Request, now: number): { mark: string; status: string } {
  const by = r.decision ? `by ${name(r.decision.by)} at ${clock(r.decision.at)}` : ''
  switch (r.state) {
    case 'pending': return { mark: '🟡', status: 'Waiting for your decision' }
    case 'denied': return { mark: '⛔', status: `Denied ${by}.${r.source.kind === 'smithers' ? '' : r.source.kind === 'claude' ? ' Claude has the answer.' : ' Nothing ran.'}` }
    case 'expired': return { mark: '⌛', status: `Expired at ${clock(r.expiresAt)}. ${r.source.kind === 'smithers' ? 'The run is still waiting in Smithers.' : r.source.kind === 'claude' ? 'Nothing was approved here.' : 'Nothing ran.'}` }
    case 'replaced': return { mark: '🔁', status: 'Replaced. The content changed, so a newer card is waiting.' }
    case 'withdrawn': return { mark: '↩️', status: r.source.kind === 'claude' ? 'Closed. Claude is no longer waiting here.' : 'Withdrawn. The script stopped waiting.' }
    case 'elsewhere': return { mark: '↪️', status: 'Closed. Smithers is no longer asking this.' }
    case 'approved': break
  }
  const chose = r.decision?.choice ? `Chose ${clip(safeText(r.decision.choice).text, 80)}` : 'Approved'
  const o = r.outcome
  if (unused(r, now)) return { mark: '⚠️', status: `${chose} ${by}, but nothing used the approval in time. Nothing ran.` }
  if (!o) return { mark: '✅', status: `${chose} ${by}. ${r.source.kind === 'smithers' ? 'Telling Smithers.' : 'Waiting for it to start.'}` }
  switch (o.kind) {
    case 'used': return { mark: '✅', status: `${chose} ${by}. ${r.source.kind === 'smithers' ? 'Smithers has the answer.' : r.source.kind === 'claude' ? 'Claude has the answer.' : 'The script continued.'}` }
    case 'running': return { mark: '✅', status: `${chose} ${by}. Running since ${clock(o.at)}.` }
    case 'changed': return { mark: '⚠️', status: `${chose} ${by}, but the content changed afterwards. Nothing ran.` }
    case 'stopped': return { mark: '↩️', status: `${chose} ${by}, but ${r.source.kind === 'claude' ? 'Claude was no longer waiting here.' : 'the script was stopped first. Nothing ran.'}` }
    case 'refused': return { mark: '⚠️', status: `${chose} ${by}, but Smithers did not confirm it.` }
    case 'lost': return { mark: '⚠️', status: `${chose} ${by}. It started, then Relay was stopped. Check the result yourself.` }
    case 'finished': return o.exit === 0
      ? { mark: '✅', status: `${chose} ${by}. Finished in ${duration(o.ms)}.` }
      : { mark: '❌', status: `${chose} ${by}. Failed after ${duration(o.ms)} (${o.signal ? `signal ${o.signal}` : `exit ${o.exit}`}).` }
  }
}

/** `room` is how many characters one message can hold in total. Whatever is shortened here is complete in the attachment. */
export function card(r: Request, room: number, now: number): Card {
  const s = r.subject
  const open = r.state === 'pending'
  let shortened = false
  const short = (text: string, max: number) => {
    if (text.length <= max || room > 1e6) return text
    shortened = true
    return `${clip(text, max - 1)}…`
  }
  const title = safeText(s.title)
  const command = s.command ? safeText(shellWords(s.command)) : null
  const pinned = s.files.filter(f => f.text === undefined).map(f => `${safeText(basename(f.path)).text} (${f.bytes.toLocaleString('en-US')} bytes, ${f.sha256.slice(0, 8)})`)
  const content = safeText(fullText(r))
  const shortTitle = short(title.text, 150)
  const facts: string[] = []
  const runs = command && short(command.text, 400)
  if (pinned.length) facts.push(`Also pinned: ${short(pinned.join(', '), 300)}`)
  if (s.git) facts.push(`Commit: ${s.git.commit.slice(0, 12)}${s.git.dirty ? ` with uncommitted changes ${s.git.dirty.slice(0, 8)}` : ''}`)
  // These fields are not part of the version, so shortening them hides nothing that was approved.
  facts.push(`From: ${clip(safeText(r.origin).text, 100)}`)
  facts.push(open
    ? `Version ${shortVersion(r.digest)} · expires at ${clock(r.expiresAt)}, in ${duration(r.expiresAt - now)}`
    : `Version ${shortVersion(r.digest)}`)
  const note = r.note ? safeText(r.note.text).text : ''
  if (r.note) facts.push(`Note from ${name(r.note.by)}: ${note.length > 300 ? `${clip(note, 299)}…` : note}`)
  const head = status(r, now)
  const warnings: string[] = []
  const hidden = title.hiddenCharacters + content.hiddenCharacters + (command?.hiddenCharacters ?? 0)
  const masked = title.maskedSecrets + content.maskedSecrets + (command?.maskedSecrets ?? 0)
  if (open && hidden) warnings.push(`${hidden} hidden ${hidden === 1 ? 'character is' : 'characters are'} shown as ⟨U+…⟩. They can make text read differently from what runs.`)
  if (open && masked) warnings.push(`${masked} secret-looking ${masked === 1 ? 'value is' : 'values are'} masked here.`)
  if (r.outcome?.kind === 'changed' || r.outcome?.kind === 'refused') warnings.push(clip(safeText(r.outcome.detail).text, 300))

  const used = [head.status, shortTitle, runs ?? '', ...facts, ...warnings].reduce((n, t) => n + t.length + 4, 0)
  const fits = content.text.length <= room - used - 200 && !shortened
  const shown = fits ? content.text : clip(content.text, Math.max(0, Math.min(900, room - used - 200)))
  if (open && !fits) {
    warnings.unshift(shown.length < content.text.length
      ? `Only the first ${shown.length.toLocaleString('en-US')} of ${content.text.length.toLocaleString('en-US')} characters fit here. Read the attached file before you decide.`
      : 'Some details are shortened here. Read the attached file before you decide.')
  }
  if (!open && !fits) warnings.push(`Shortened here. workroom-relay show ${r.id} has everything.`)
  const everything = [title.text, content.text, command && `Runs: ${command.text}`, pinned.length && `Also pinned: ${pinned.join(', ')}`].filter(Boolean).join('\n\n')

  const version = shortVersion(r.digest)
  const buttons: Button[] = !open ? [] : [
    ...(s.choices.length
      ? s.choices.map((c, i): Button => ({ label: clip(safeText(c).text, 60), action: `c${i}`, tone: 'plain' }))
      : [{ label: `Approve ${version}`, action: 'a', tone: 'yes' } satisfies Button]),
    { label: s.choices.length ? 'None of these' : 'Deny', action: 'd', tone: 'no' },
  ]
  return {
    ...head, title: shortTitle, runs, content: shown,
    attachment: fits ? null : { name: `review-${version}.txt`, text: everything }, facts, warnings, buttons,
  }
}

/** Identifies what is drawn. The countdown is left out so a card is not redrawn every second. */
export const fingerprint = (r: Request, now: number): string =>
  JSON.stringify([r.state, r.expiresAt, r.decision, r.note?.text ?? null, r.outcome, unused(r, now)])

export const encodeAction = (action: string, r: Request): string => `r1|${action}|${r.id}|${r.digest.slice(0, 16)}`

export function decodeAction(data: string): { action: string; id: string; seen: string } | null {
  const m = /^r1\|(a|d|c\d{1,2})\|([a-z0-9]{10})\|([0-9a-f]{16})$/.exec(data)
  return m ? { action: m[1]!, id: m[2]!, seen: m[3]! } : null
}

/** What the person sees after a tap that did not decide anything. */
export const refusal = {
  forbidden: 'You are not an approver for this request. Nothing changed.',
  'wrong-version': 'This button belongs to a different version. Nothing changed. Use the newest card.',
  expired: 'This request expired. Nothing ran.',
  unknown: 'This Relay has no record of that request. Nothing changed.',
} as const

export function terminal(c: Card): string {
  const line = (t: string) => t.split('\n').map(l => `  ${l}`).join('\n')
  return [
    `${c.mark} ${c.status}`, '', line(c.title), '',
    ...(c.runs ? [line(`Runs: ${c.runs}`), ''] : []),
    ...(c.content ? [line(c.content), ''] : []),
    ...c.facts.map(line), ...c.warnings.map(w => line(`Warning: ${w}`)),
  ].join('\n')
}

// Text that reaches a reviewer. Hidden characters are made visible and secrets are masked.

// Controls, bidirectional overrides, spaces that are not a space, and everything Unicode says to draw as nothing can make
// a command read differently from what runs. Tab, newline, the emoji selector after an emoji and the wide space between
// Japanese or Chinese words are ordinary.
const hidden = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u2800\ufff9-\ufffb]|(?<=[\x21-\x7e])\u3000|\u3000(?=[\x21-\x7e])|(?!\ufe0f)\p{Default_Ignorable_Code_Point}|(?<!\p{Extended_Pictographic})\ufe0f(?!\u20e3)/gu

const secrets: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, 'private key'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b/g, 'GitHub token'],
  [/\bgithub_pat_[A-Za-z0-9_]{50,}\b/g, 'GitHub token'],
  [/\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g, 'Slack token'],
  [/\bxapp-[A-Za-z0-9-]{10,}/g, 'Slack token'],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, 'AWS key'],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, 'API key'],
  [/\b[sr]k_live_[A-Za-z0-9]{16,}/g, 'Stripe key'],
  [/\bnpm_[A-Za-z0-9]{36}\b/g, 'npm token'],
  [/\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g, 'Telegram token'],
]

export interface SafeText { text: string; hiddenCharacters: number; maskedSecrets: number }

export function safeText(input: string): SafeText {
  const plain = input.replace(/\r\n/g, '\n')
  const marks = [...plain.matchAll(hidden)]
  // A zero-width character inside a token hides it from the patterns. So they run on the text without hidden characters,
  // and what they find is cut from the original. Every hidden character outside a secret stays marked.
  const cuts = marks.length ? secretsIn(plain.replace(hidden, '')) : []
  const at = (compact: number) => { let i = compact; for (const m of marks) { if (m.index > i) break; i += m[0].length } return i }
  const reveal = (t: string) => t.replace(hidden, c => `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`)
  let text = '', from = 0
  for (const c of cuts) {
    text += `${reveal(plain.slice(from, at(c.start)))}[hidden: ${c.name}]`
    from = at(c.end - 1) + 1
  }
  text += reveal(plain.slice(from))
  let maskedSecrets = cuts.length
  for (const [pattern, name] of secrets) text = text.replace(pattern, () => { maskedSecrets++; return `[hidden: ${name}]` })
  return { text, hiddenCharacters: marks.length, maskedSecrets }
}

function secretsIn(text: string): Array<{ start: number; end: number; name: string }> {
  const found = secrets.flatMap(([pattern, name]) => [...text.matchAll(pattern)].map(m => ({ start: m.index, end: m.index + m[0].length, name })))
  let last = 0
  return found.sort((a, b) => a.start - b.start).filter(f => f.start >= last && (last = f.end))
}

/** True when text looks the same on a button as it does in the program that receives it. */
export const isPlain = (text: string): boolean => safeText(text).text === text

/** Shortens without splitting a surrogate pair. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text
  let end = Math.max(0, max)
  if (end > 0 && /[\ud800-\udbff]/.test(text[end - 1]!)) end--
  return text.slice(0, end)
}

/** Renders argv so that every argument boundary is visible and the line can be pasted into a shell. */
export const shellWords = (argv: readonly string[]): string =>
  argv.map(a => /^[A-Za-z0-9_\/.,:=@%+-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`).join(' ')

export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 90) return `${s} s`
  const m = Math.round(s / 60)
  if (m < 90) return `${m} min`
  const h = Math.round(m / 60)
  return h < 48 ? `${h} h` : `${Math.round(h / 24)} days`
}

/** Accepts 90s, 30m, 4h, 7d. */
export function parseDuration(value: string): number | null {
  const m = /^(\d{1,6})(s|m|h|d)$/.exec(value.trim())
  if (!m) return null
  const ms = Number(m[1]) * { s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[m[2] as 's' | 'm' | 'h' | 'd']
  return ms > 0 ? ms : null
}

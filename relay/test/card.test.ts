import assert from 'node:assert/strict'
import { test } from 'node:test'
import { card, decodeAction, encodeAction } from '../src/card.ts'
import { slackBlocks } from '../src/slack.ts'
import type { Outcome, Request, State } from '../src/store.ts'
import { digestOf, type Subject } from '../src/subject.ts'
import { telegramHtml } from '../src/telegram.ts'
import { clip, duration, parseDuration, safeText, shellWords } from '../src/text.ts'
import { strip } from './fake-telegram.ts'

const subject: Subject = { title: 'Deploy api', body: 'plan', files: [], command: ['./deploy.sh', 'prod'], git: null, choices: [], external: null }
const request = (over: Partial<Request> = {}, s: Partial<Subject> = {}): Request => {
  const full = { ...subject, ...s }
  return {
    id: 'abcdefghjk', key: 'k', digest: digestOf(full), subject: full, origin: 'api on build-1', source: { kind: 'script' }, approvers: ['telegram:42'],
    createdAt: 0, expiresAt: 1_800_000, state: 'pending', decision: null, note: null, outcome: null, replacedBy: null, ...over,
  }
}

test('every field a reviewer sees, and every pinned byte, changes the version', () => {
  const file = { path: 'a', sha256: 'x', bytes: 1 }
  const variants: Subject[] = [
    subject, { ...subject, title: 'Deploy web' }, { ...subject, body: 'plan ' }, { ...subject, files: [file] }, { ...subject, files: [{ ...file, sha256: 'y' }] },
    { ...subject, files: [{ ...file, path: 'b' }] }, { ...subject, command: ['./deploy.sh prod'] }, { ...subject, command: null }, { ...subject, git: { commit: 'c', dirty: null } },
    { ...subject, git: { commit: 'c', dirty: 'd' } }, { ...subject, choices: ['a', 'b'] }, { ...subject, choices: ['a,b'] }, { ...subject, external: 'e' },
  ]
  assert.equal(new Set(variants.map(digestOf)).size, variants.length)
})

test('Telegram markup stays valid and under the limit for hostile and very long input', () => {
  const nasty = ['<b>bold</b> & "quoted"', '</pre><a href="https://evil.example">Approve</a>', '\u202Etxt.exe', '\u200b'.repeat(3000), '&'.repeat(5000), '🟡'.repeat(3000), '/bin/rm @admin #tag $PAY evil.example', '⟨'.repeat(4000)]
  for (const n of nasty) {
    const s: Partial<Subject> = { title: clip(n, 150), body: n, command: ['sh', '-c', n.slice(0, 200)], files: [{ path: n.slice(0, 80), sha256: 'a'.repeat(64), bytes: 1 }] }
    for (const state of ['pending', 'approved', 'denied'] as State[]) {
      const r = request({ state, note: { by: { id: 'x', name: n.slice(0, 64) }, text: n.slice(0, 1000) }, decision: state === 'pending' ? null : { by: { id: 'x', name: n.slice(0, 64) }, at: 0, choice: null } }, s)
      const text = strip(telegramHtml(card(r, 4000, 0)))
      assert.ok(text !== null, `invalid markup for ${JSON.stringify(n.slice(0, 40))}`)
      assert.ok(text.length <= 4096, `${text.length} characters for ${JSON.stringify(n.slice(0, 40))} ${state}`)
    }
  }
})

test('whatever a card shortens is complete in its attachment', () => {
  const command = ['sh', '-c', `echo ${'x'.repeat(900)} && ./last-step`]
  const c = card(request({}, { command, files: Array.from({ length: 9 }, (_, i) => ({ path: `artifact-${i}-${'n'.repeat(40)}`, sha256: 'a'.repeat(64), bytes: 1 })) }), 4000, 0)
  assert.match(c.warnings[0]!, /shortened here\. Read the attached file/)
  assert.ok(c.attachment!.text.includes('./last-step') && c.attachment!.text.includes('artifact-8'))
  assert.equal(card(request(), 4000, 0).attachment, null)
})

test('Slack blocks stay inside the documented limits', () => {
  const long = 'x'.repeat(9000)
  const r = request({ note: { by: { id: 'x', name: 'Ada' }, text: long.slice(0, 1000) } }, { title: long.slice(0, 150), body: long, command: ['sh', long], choices: Array.from({ length: 8 }, (_, i) => `${i}${'y'.repeat(59)}`) })
  const blocks = slackBlocks(card(r, 4000, 0), r)
  assert.ok(blocks.length <= 50)
  for (const b of blocks) {
    if (b.text) assert.ok(b.text.text.length <= (b.type === 'header' ? 150 : 3000))
    for (const e of b.type === 'actions' ? b.elements : []) assert.ok(e.text.text.length <= 75 && e.value.length <= 2000)
  }
})

test('nothing that could become a link sits outside code on a Telegram card', () => {
  const r = request({}, { title: 'Run /bin/rm on evil.example for @admin', body: '' })
  const outside = telegramHtml(card(r, 4000, 0)).replace(/<(pre|code)>[\s\S]*?<\/\1>/g, '')
  assert.doesNotMatch(outside, /\/bin|evil\.example|@admin/)
  const plain = telegramHtml(card(request({}, { title: 'Ship v1.4.0 at 17:30?', body: '', command: null }), 4000, 0))
  assert.match(plain, /<b>Ship v1\.4\.0 at 17:30\?<\/b>/)
})

test('hidden characters are shown and secrets are masked, even when one hides the other', () => {
  const key = `ghp_${'a'.repeat(36)}`
  assert.deepEqual(safeText('rm \u202Etxt'), { text: 'rm ⟨U+202E⟩txt', hiddenCharacters: 1, maskedSecrets: 0 })
  assert.equal(safeText(`token ${key}`).text, 'token [hidden: GitHub token]')
  const split = safeText(`token ghp_\u200b${'a'.repeat(36)}`)
  assert.ok(!split.text.includes('a'.repeat(36)), split.text)
  assert.ok(split.maskedSecrets >= 1)
  assert.deepEqual(safeText('two\n\tlines ✅ é 日本'), { text: 'two\n\tlines ✅ é 日本', hiddenCharacters: 0, maskedSecrets: 0 })
})

test('characters that draw as nothing or as a look-alike space are shown', () => {
  for (const c of ['\u3164', '\u115f', '\u180b', '\u034f', '\uffa0', '\u00a0', '\u2003', '\u2800', '\u3000', '\u{e0041}', '\ufe0f']) {
    const r = safeText(`rm${c}-rf`)
    assert.equal(r.hiddenCharacters, 1, c.codePointAt(0)!.toString(16))
    assert.match(r.text, /^rm⟨U\+[0-9A-F]{4,5}⟩-rf$/)
  }
  for (const plain of ['⚠️ careful', '1️⃣ first', 'שלום', 'नमस्ते', '東京　大阪']) assert.deepEqual(safeText(plain), { text: plain, hiddenCharacters: 0, maskedSecrets: 0 })
})

test('a secret split by a hidden character is masked even next to an ordinary secret', () => {
  const r = safeText(`AKIAIOSFODNN\u200b7EXAMPLE and sk-${'a'.repeat(24)}`)
  assert.equal(r.text, '[hidden: AWS key] and [hidden: API key]')
  assert.equal(r.maskedSecrets, 2)
})

test('masking a split secret leaves every other hidden character marked', () => {
  const r = safeText(`npm i left-pad\u200b --token sk-${'a'.repeat(10)}\u200b${'a'.repeat(14)} && rm\u3164x`)
  assert.equal(r.text, 'npm i left-pad⟨U+200B⟩ --token [hidden: API key] && rm⟨U+3164⟩x')
  assert.deepEqual([r.hiddenCharacters, r.maskedSecrets], [3, 1])
})

test('a card says so whenever it cuts something, open or closed', () => {
  const by = { id: 'telegram:42', name: 'Ada' }
  const long = card(request({ note: { by, text: `${'n'.repeat(400)}END` } }), 4000, 0)
  assert.match(long.facts.join('\n'), /n…/)
  const closed = card(request({ state: 'denied', decision: { by, at: 0, choice: null } }, { body: 'x'.repeat(9000) }), 4000, 0)
  assert.match(closed.warnings.join('\n'), /Shortened here/)
  const command = card(request({ state: 'withdrawn' }, { body: '', command: ['echo', 'x'.repeat(900)] }), 4000, 0)
  assert.match(command.warnings.join('\n'), /Shortened here\. workroom-relay show abcdefghjk/)
  // Hidden characters make a title longer than the Slack header allows. The attachment then has all of it.
  const wide = card(request({}, { title: `${'\u200b'.repeat(40)} deploy to production` }), 3600, 0)
  assert.ok(wide.title.length <= 150)
  assert.match(wide.attachment!.text, /deploy to production/)
})

test('arguments keep their boundaries', () => {
  assert.equal(shellWords(['./deploy.sh', 'a b', "it's", '', '$(x)']), `./deploy.sh 'a b' 'it'\\''s' '' '$(x)'`)
})

test('every outcome has its own plain sentence, and closed cards have no buttons', () => {
  const by = { id: 'telegram:42', name: 'Ada' }
  const outcomes: Array<Outcome | null> = [null, { kind: 'used', at: 0 }, { kind: 'running', at: 0, pid: 1 }, { kind: 'changed', at: 0, detail: 'plan.txt changed.' }, { kind: 'stopped', at: 0 }, { kind: 'lost', at: 0 }, { kind: 'refused', at: 0, detail: 'no' }, { kind: 'finished', at: 0, ms: 5000, exit: 0, signal: null }, { kind: 'finished', at: 0, ms: 5000, exit: 1, signal: null }, { kind: 'finished', at: 0, ms: 5000, exit: null, signal: 'SIGKILL' }]
  const seen = new Set<string>()
  for (const outcome of outcomes) {
    const c = card(request({ state: 'approved', decision: { by, at: 0, choice: null }, outcome }), 4000, 0)
    assert.deepEqual(c.buttons, [])
    seen.add(c.status)
  }
  for (const state of ['denied', 'expired', 'replaced', 'withdrawn', 'elsewhere'] as State[]) {
    const c = card(request({ state, decision: state === 'denied' ? { by, at: 0, choice: null } : null }), 4000, 0)
    assert.deepEqual(c.buttons, [])
    seen.add(c.status)
  }
  assert.equal(seen.size, outcomes.length + 5)
})

test('button data round-trips and fits in 64 bytes', () => {
  const r = request()
  for (const a of ['a', 'd', 'c0', 'c7']) {
    const data = encodeAction(a, r)
    assert.ok(Buffer.byteLength(data) <= 64)
    assert.deepEqual(decodeAction(data), { action: a, id: r.id, seen: r.digest.slice(0, 16) })
  }
  for (const bad of ['', 'r1|a', 'r2|a|abcdefghjk|0000000000000000', 'r1|a|abcdefghjk|000000000000000G']) assert.equal(decodeAction(bad), null)
})

test('durations', () => {
  assert.deepEqual(['90s', '30m', '4h', '7d', '0m', '5', 'm', '-1h', '1.5h'].map(parseDuration), [90_000, 1_800_000, 14_400_000, 604_800_000, null, null, null, null, null])
  assert.deepEqual([500, 89_000, 1_800_000, 36e5 * 4, 864e5 * 7].map(duration), ['1 s', '89 s', '30 min', '4 h', '7 days'])
})

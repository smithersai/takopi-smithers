// Draws every state of the card with the code that sends it. Writes one self-contained page.
// node scripts/cards.ts docs/cards.html
import { writeFileSync } from 'node:fs'
import { card, type Card } from '../src/card.ts'
import { describe } from '../src/claude.ts'
import type { Outcome, Request, State } from '../src/store.ts'
import { digestOf, type Subject } from '../src/subject.ts'
import { escapeHtml, telegramHtml } from '../src/telegram.ts'

const at = (h: number, m: number) => Date.UTC(2026, 11, 28, h, m)
const now = at(17, 0)
const ada = { id: 'telegram:42', name: 'Ada' }
const plan = `Terraform will perform the following actions:

  # aws_instance.api must be replaced
-/+ resource "aws_instance" "api" {
      ~ ami           = "ami-0a1b" -> "ami-0c2d"
        instance_type = "m7g.large"
    }

Plan: 1 to add, 0 to change, 1 to destroy.`
const base: Subject = {
  title: 'Replace the api server', body: '', files: [{ path: 'plan.txt', sha256: 'f'.repeat(64), bytes: plan.length, text: plan }, { path: 'tfplan', sha256: '7c1e09aa'.repeat(8), bytes: 48_213 }],
  command: ['terraform', 'apply', 'tfplan'], git: { commit: '4f62ddf814e3af504fc014354c91ac3d5764dafe', dirty: null }, choices: [], external: null,
}
const make = (state: State, over: Partial<Request> = {}, s: Partial<Subject> = {}): Request => {
  const subject = { ...base, ...s }
  return { id: 'abcdefghjk', key: 'k', digest: digestOf(subject), subject, origin: 'infra on build-1', source: { kind: 'script' }, approvers: [ada.id], createdAt: now, expiresAt: at(17, 30), state, decision: null, note: null, outcome: null, replacedBy: null, ...over }
}
const yes = (outcome: Outcome | null, s: Partial<Subject> = {}) => make('approved', { decision: { by: ada, at: at(17, 4), choice: null }, outcome }, s)

const scenes: Array<[string, string, Request]> = [
  ['Waiting', 'The version on the button is the version that runs.', make('pending')],
  ['Finished', 'The same card reports how the command ended.', yes({ kind: 'finished', at: at(17, 6), ms: 128_000, exit: 0, signal: null })],
  ['Failed', 'A failure also sends a message, because edits are silent.', yes({ kind: 'finished', at: at(17, 5), ms: 41_000, exit: 1, signal: null })],
  ['Changed after the tap', 'Relay reads the files again before it runs anything.', yes({ kind: 'changed', at: at(17, 4), detail: 'plan.txt changed after it was approved.' })],
  ['Denied with a note', 'Reply to the card to say why. A reply never decides.', make('denied', { decision: { by: ada, at: at(17, 4), choice: null }, note: { by: ada, text: 'Wait for the migration to finish.' } })],
  ['Replaced', 'New content voids the old card.', make('replaced')],
  ['Expired', 'No answer means no.', make('expired')],
  ['Pick one', 'ask prints the chosen value for your script.', make('pending', {}, { title: 'Which region goes first?', files: [], command: null, git: null, body: 'Both regions passed the canary.', choices: ['us-east-1', 'eu-west-1'] })],
  ['Claude Code prompt', 'The whole tool call, before Claude makes it.', make('pending', { source: { kind: 'claude', pid: 1 }, origin: 'Claude Code in api on build-1' }, { ...describe({ transcript: '', session: 's', cwd: '/work/api', tool: 'Bash', input: { command: 'git push origin main', description: 'Publish the fix', dangerouslyDisableSandbox: true } })!.subject })],
  ['Smithers run', 'A waiting gate, with what it grants.', make('pending', { source: { kind: 'smithers', dir: '/work', runId: 'run-17', payload: {} }, origin: 'api on build-1' }, { title: 'Ship v1.4.0?', files: [], command: null, git: null, body: 'Flow: release\nRun: run-17\nGrants: proc:spawn:*, net:connect:*\nLasts for: run', external: 'x' })],
  ['Something hidden', 'Invisible characters and secrets are pointed out.', make('pending', {}, { title: 'Clean the cache', files: [], git: null, body: `rm -rf ./cache\u202E/ohce\nTOKEN=ghp_${'a'.repeat(36)}`, command: ['./clean.sh'] })],
]

const slack = (c: Card) => [
  `<p>${c.mark} ${escapeHtml(c.status)}</p>`, `<h4>${escapeHtml(c.title)}</h4>`, c.runs && `<p>Runs: ${escapeHtml(c.runs)}</p>`, c.content && `<pre>${escapeHtml(c.content)}</pre>`,
  `<p>${c.facts.map(escapeHtml).join('<br>')}</p>`, ...c.warnings.map(w => `<p>⚠️ ${escapeHtml(w)}</p>`),
].filter(Boolean).join('')
const buttons = (c: Card, service: string) => c.buttons.length
  ? `<div class="buttons ${service}${c.buttons.length > 2 ? ' stack' : ''}">${c.buttons.map(b => `<span class="${b.tone}">${escapeHtml(b.label)}</span>`).join('')}</div>` : ''

const html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Workroom Relay cards</title>
<style>
:root{color-scheme:light dark;--bg:light-dark(#f4f4f1,#141513);--ink:light-dark(#1b1c1a,#ecece6);--soft:light-dark(#62645d,#a3a59b);--card:light-dark(#fff,#20221f);--line:light-dark(#dcdcd5,#343731);--code:light-dark(#f1f1ec,#171916);--yes:#1f7a44;--no:#b3332b}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,sans-serif}
main{max-width:1240px;margin:auto;padding:48px 24px 80px}h1{font-size:32px;line-height:1.15;margin:0 0 8px;letter-spacing:-.02em}header p{margin:0;max-width:62ch;color:var(--soft)}
nav{display:flex;gap:8px;margin:24px 0 32px}nav label{padding:8px 16px;border:1px solid var(--line);border-radius:8px;cursor:pointer}
input{position:absolute;opacity:0}#tg:checked~nav [for=tg],#sl:checked~nav [for=sl]{background:var(--ink);color:var(--bg);border-color:var(--ink)}
#tg:focus-visible~nav [for=tg],#sl:focus-visible~nav [for=sl]{outline:3px solid #4a7dff;outline-offset:2px}
#tg:checked~section .slack,#sl:checked~section .telegram{display:none}
section{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(100%,360px),1fr));gap:40px 28px;align-items:start}
article h2{font-size:17px;margin:0}article>p{margin:0 0 12px;color:var(--soft);font-size:14px}
.bubble{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 16px;font-size:15px;line-height:1.42;white-space:pre-wrap;overflow-wrap:anywhere}
.bubble.slack{white-space:normal;border-radius:6px;border-left:4px solid var(--line)}.bubble p,.bubble h4{margin:0 0 8px}
pre{margin:0;background:var(--code);border-radius:8px;padding:10px 12px;font:12.5px/1.45 ui-monospace,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
.slack pre{margin:0 0 8px}code{font:13px ui-monospace,Menlo,monospace}
.buttons{display:flex;gap:6px;margin-top:6px}.buttons.stack{flex-direction:column}.buttons span{flex:1;text-align:center;padding:11px 12px;border-radius:9px;font-weight:600;font-size:15px;border:1px solid var(--line);background:var(--card)}
.buttons .yes{background:var(--yes);color:#fff;border-color:var(--yes)}.buttons .no{background:var(--no);color:#fff;border-color:var(--no)}
.buttons.slack span{flex:none}.buttons.slack.stack{flex-direction:row;flex-wrap:wrap}
</style>
<main><header><h1>Workroom Relay cards</h1><p>Every state a request can reach, drawn by the code that sends it. The plan and names are examples. Colours follow this page, not the chat apps.</p></header>
<input type="radio" name="s" id="tg" checked><input type="radio" name="s" id="sl">
<nav aria-label="Chat service"><label for="tg">Telegram</label><label for="sl">Slack</label></nav>
<section>${scenes.map(([name, why, r]) => {
  const t = card(r, 4000, now), s = card(r, 3600, now)
  return `<article><h2>${name}</h2><p>${why}</p><div class="telegram"><div class="bubble">${telegramHtml(t)}</div>${buttons(t, 'telegram')}</div><div class="slack"><div class="bubble slack">${slack(s)}</div>${buttons(s, 'slack')}</div></article>`
}).join('\n')}</section></main></html>
`
writeFileSync(process.argv[2] ?? 'docs/cards.html', html)

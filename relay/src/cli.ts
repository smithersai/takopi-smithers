import { spawn } from 'node:child_process'
import { randomInt } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { constants, hostname, userInfo } from 'node:os'
import { basename } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'

import { card, terminal } from './card.ts'
import { answeredElsewhere, describe, hookOutput, parseCall, settings } from './claude.ts'
import { addApprover, ConfigError, configPath, loadConfig, openChannel, saveConfig, savedApprovers, statePath, telegramOffset } from './config.ts'
import { ChannelError } from './channel.ts'
import { Engine } from './engine.ts'
import { buildSubject, changedSince, InputError, origin } from './request.ts'
import { Slack } from './slack.ts'
import { Smithers } from './smithers.ts'
import { Store } from './store.ts'
import { digestOf, shortVersion } from './subject.ts'
import { Telegram } from './telegram.ts'
import { duration, parseDuration, safeText } from './text.ts'
import type { Spec } from './request.ts'
import type { Actor, Request } from './store.ts'

const EXIT = { ok: 0, usage: 2, denied: 10, expired: 11, changed: 12, closed: 13, unavailable: 69, interrupted: 130 } as const

const help = `workroom-relay: approve a waiting script, Claude Code prompt or Smithers run from Telegram or Slack

Usage
  workroom-relay init [--slack]                     Connect a bot, then approve a test card from your phone
  workroom-relay run <title> [options] -- <command> Ask, then run the command if the answer is yes
  workroom-relay ask <title> [options]              Ask, then let your script act on the exit code
  workroom-relay claude --settings                  Print the settings that send Claude Code's permission prompts to chat
  workroom-relay serve --smithers <dir>             Send every waiting Smithers approval in a project to chat
  workroom-relay invite                             Let another person approve
  workroom-relay list [--json]                      Recent requests and who decided them
  workroom-relay show <id> [--json]                 One request, its content and its full history
  workroom-relay doctor                             Check the bot, the chat and the approvers
  workroom-relay --version

Options for run and ask
  --file <path>       Show this text file on the card and pin its content. Repeatable
  --pin <path>        Pin this file without showing it, such as a binary plan. Repeatable
  --body <text>       Show this text. Use - to read it from standard input
  --git               Pin the current commit and any uncommitted changes
  --choice <value>    Offer this answer instead of Approve. Repeatable. ask prints the chosen value
  --expires <time>    How long to wait, such as 90s, 30m, 4h or 7d. Default 30m
  --key <name>        Requests with the same key replace each other. Default: the title and the current folder
  --json              Print a receipt on standard output (ask only)

Options for the claude command inside those settings
  --expires <time>    How long to wait. Keep it shorter than the hook's timeout
  --deny-on-expiry    Tell Claude no when nobody answers. Otherwise the terminal keeps asking

Exit codes
  0 approved   10 denied   11 expired   12 the content changed after approval   13 replaced, withdrawn or already used
  2 wrong usage   69 the chat service cannot be used   run returns the command's own code once it starts
`

const err = (line: string) => { process.stderr.write(`${line}\n`) }
const relay = (line: string) => err(`relay: ${line}`)

function receipt(r: Request) {
  return {
    id: r.id, title: r.subject.title, state: r.state, version: r.digest, choice: r.decision?.choice ?? null,
    decidedBy: r.decision?.by ?? null, decidedAt: r.decision ? new Date(r.decision.at).toISOString() : null,
    note: r.note?.text ?? null, outcome: r.outcome, files: r.subject.files.map(({ path, sha256, bytes }) => ({ path, sha256, bytes })),
    command: r.subject.command, git: r.subject.git,
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const c of process.stdin) chunks.push(c as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

/** With no chat connected, a person at the terminal can still answer. */
async function askHere(store: Store, r: Request, me: Actor, halt: AbortController): Promise<void> {
  err(`\n${terminal(card(r, 1e9, Date.now()))}\n`)
  const rl = createInterface({ input: process.stdin, output: process.stderr })
  const stop = AbortSignal.timeout(Math.max(1, Math.min(r.expiresAt - Date.now(), 2 ** 31 - 1)))
  const choices = r.subject.choices
  try {
    for (;;) {
      const prompt = choices.length ? `${choices.map((c, i) => `${i + 1}) ${safeText(c).text}`).join('  ')}  n) none: ` : 'Approve this version? Type yes or no: '
      const answer = (await rl.question(prompt, { signal: stop })).trim().toLowerCase()
      const choice = choices.length ? choices[Number(answer) - 1] ?? null : null
      if (choices.length ? choice !== null : answer === 'yes') { store.decide(r.id, r.digest, me, { kind: 'approve', choice }, [me.id]); return }
      if (['n', 'no', 'none'].includes(answer)) { store.decide(r.id, r.digest, me, { kind: 'deny' }, [me.id]); return }
    }
  } catch {
    // Time ran out, or the person pressed Ctrl-C or Ctrl-D.
    if (stop.aborted) return
    err('')
    halt.abort()
  } finally { rl.close() }
}

async function request(mode: 'ask' | 'run', argv: string[]): Promise<number> {
  const split = argv.indexOf('--')
  const command = split < 0 ? [] : argv.slice(split + 1)
  const { values, positionals } = parseArgs({
    args: split < 0 ? argv : argv.slice(0, split), allowPositionals: true,
    options: {
      file: { type: 'string', multiple: true }, pin: { type: 'string', multiple: true }, body: { type: 'string' }, git: { type: 'boolean' },
      choice: { type: 'string', multiple: true }, expires: { type: 'string' }, key: { type: 'string' }, json: { type: 'boolean' },
    },
  })
  if (positionals.length !== 1) throw new InputError(positionals.length ? `Put the title in quotes: workroom-relay ${mode} "${positionals.join(' ')}"` : `Give the request a title: workroom-relay ${mode} "Deploy api"${mode === 'run' ? ' -- ./deploy.sh' : ''}`)
  if (mode === 'run' && !command.length) throw new InputError(`Put the command after --: workroom-relay run "${positionals[0]}" -- ./deploy.sh`)
  if (mode === 'run' && values.choice) throw new InputError('Use --choice with ask. run only needs yes or no.')
  if (mode === 'run' && values.json) throw new InputError('Use --json with ask. run leaves standard output to your command.')
  if (mode === 'ask' && split >= 0) throw new InputError('ask does not run a command. Use workroom-relay run instead.')
  const ttl = parseDuration(values.expires ?? '30m')
  if (ttl === null || ttl > 30 * 864e5) throw new InputError('Write --expires as a number and a unit, up to 30 days: 90s, 30m, 4h or 7d.')
  const spec: Spec = {
    title: positionals[0]!, body: values.body === '-' ? await readStdin() : values.body ?? '', show: values.file ?? [], pin: values.pin ?? [],
    git: values.git ?? false, choices: values.choice ?? [], command: mode === 'run' ? command : null,
  }
  const subject = buildSubject(spec)
  const config = loadConfig()
  const me: Actor = { id: `local:${userInfo().username}`, name: userInfo().username }
  if (!config && !(process.stdin.isTTY && process.stderr.isTTY)) {
    relay('no chat is connected, and there is no terminal to ask in. Nothing ran. Run workroom-relay init once on this machine.')
    return EXIT.unavailable
  }
  const store = new Store(statePath())
  const { request: opened, rejoined } = store.open({
    key: values.key ?? JSON.stringify([process.cwd(), subject.title]), subject, origin: origin(), source: { kind: 'script' },
    approvers: config ? config.approvers.map(a => a.id) : [me.id], ttl,
  })
  const quit = new AbortController()
  const halt = new AbortController()
  let engine: Engine | null = null
  let running: Promise<void> = Promise.resolve()
  let child: ReturnType<typeof spawn> | null = null
  const onSignal = (signal: NodeJS.Signals) => { if (child) { if (signal !== 'SIGINT') child.kill(signal) } else halt.abort() }
  process.on('SIGINT', onSignal).on('SIGTERM', onSignal).on('SIGHUP', onSignal)
  const finish = async (code: number): Promise<number> => {
    quit.abort()
    await running
    if (values.json) process.stdout.write(`${JSON.stringify(receipt(store.get(opened.id)!), null, 2)}\n`)
    store.close()
    return code
  }

  let r = opened
  if (config) {
    const channel = openChannel(config, store)
    engine = new Engine({ store, channel, approvers: () => loadConfig()?.approvers.map(a => a.id) ?? [], say: relay })
    running = engine.run(quit.signal)
    if (r.state === 'pending') relay(`${rejoined ? 'already waiting' : 'waiting'} for ${config.approvers.map(a => a.name).join(' or ')} on ${channel.name === 'telegram' ? 'Telegram' : 'Slack'}. Version ${shortVersion(r.digest)}, request ${r.id}.`)
    try { r = await engine.settled(r.id, halt.signal) } catch (error) {
      store.stop(r.id)
      if (!(error instanceof ChannelError)) throw error
      relay(`${error.message} Nothing ran.`)
      return finish(EXIT.unavailable)
    }
  } else if (r.state === 'pending') {
    relay('no chat is connected, so this terminal is asking. Run workroom-relay init to answer from your phone.')
    await askHere(store, r, me, halt)
    store.expire()
    r = store.get(r.id)!
  }

  if (halt.signal.aborted) {
    store.stop(r.id)
    relay('stopped waiting. The request is closed and nothing ran.')
    return finish(EXIT.interrupted)
  }
  const by = r.decision ? ` by ${r.decision.by.name}` : ''
  const note = r.note ? ` Note: ${safeText(r.note.text).text}` : ''
  switch (r.state) {
    case 'pending': case 'withdrawn': relay('closed by another copy of this script. Nothing ran.'); return finish(EXIT.closed)
    case 'denied': relay(`denied${by}. Nothing ran.${note}`); return finish(EXIT.denied)
    case 'expired': relay('expired with no decision. Nothing ran.'); return finish(EXIT.expired)
    case 'replaced': relay('replaced by a newer request with different content. Nothing ran.'); return finish(EXIT.closed)
    case 'elsewhere': relay('settled elsewhere. Nothing ran.'); return finish(EXIT.closed)
    case 'approved': break
  }
  const changed = changedSince(r.subject, spec)
  if (changed) {
    store.claim(r.id, { kind: 'changed', at: Date.now(), detail: changed })
    relay(`approved${by}, but ${changed} Nothing ran. Ask again to review the new version.`)
    return finish(EXIT.changed)
  }
  const at = Date.now()
  if (!store.claim(r.id, mode === 'ask' ? { kind: 'used', at } : { kind: 'running', at, pid: process.pid })) {
    relay('this approval was already used or is too old. Nothing ran.')
    return finish(EXIT.closed)
  }
  relay(`${r.decision?.choice ? `${safeText(r.decision.choice).text} chosen` : 'approved'}${by}.${note}`)
  if (mode === 'ask') {
    if (r.decision?.choice && !values.json) process.stdout.write(`${r.decision.choice}\n`)
    return finish(EXIT.ok)
  }
  const ended = await new Promise<{ exit: number | null; signal: NodeJS.Signals | null; missing?: string }>(resolve => {
    child = spawn(command[0]!, command.slice(1), { stdio: 'inherit' })
    child.once('error', e => resolve({ exit: (e as NodeJS.ErrnoException).code === 'EACCES' ? 126 : 127, signal: null, missing: e.message }))
    child.once('exit', (exit, signal) => resolve({ exit, signal }))
  })
  if (ended.missing) relay(`the command could not start: ${ended.missing}`)
  store.finish(r.id, { kind: 'finished', at: Date.now(), ms: Date.now() - at, exit: ended.exit, signal: ended.signal })
  return finish(ended.signal ? 128 + (constants.signals[ended.signal] ?? 0) : ended.exit ?? 1)
}

/**
 * Runs as a Claude Code hook. An approval or a denial is printed for Claude. Every other ending prints nothing, so the
 * prompt in the terminal keeps waiting and nothing is approved by accident.
 */
async function claude(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { settings: { type: 'boolean' }, expires: { type: 'string' }, 'deny-on-expiry': { type: 'boolean' } } })
  if (values.settings) { process.stdout.write(`${settings}\n`); return EXIT.ok }
  // Claude stops a hook after ten minutes unless its settings say otherwise.
  const ttl = parseDuration(values.expires ?? '9m')
  if (ttl === null) throw new InputError('Write --expires as a number and a unit, such as 9m or 55m.')
  if (process.stdin.isTTY) throw new InputError('This command is a Claude Code hook. Add it with: workroom-relay claude --settings')
  const call = parseCall(await readStdin())
  // Exit code 2 also blocks the call if someone installs this on PreToolUse, where silence would let it through.
  if (!call) throw new InputError('This is not a Claude Code permission request. Nothing was approved. Use the settings from workroom-relay claude --settings.')
  const described = describe(call)
  if (!described) return EXIT.ok
  const config = loadConfig()
  if (!config) throw new ConfigError('No chat is connected, so Claude is asking in the terminal. Run workroom-relay init.')
  const store = new Store(statePath())
  const halt = new AbortController()
  const quit = new AbortController()
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(s, () => halt.abort())
  const { request: opened } = store.open({
    // Parallel subagents ask at the same time, so each different call keeps its own card.
    key: JSON.stringify(['claude', call.session, digestOf(described.subject)]), subject: described.subject, origin: `Claude Code in ${basename(call.cwd)} on ${hostname()}`,
    source: { kind: 'claude', pid: process.pid }, approvers: config.approvers.map(a => a.id), ttl,
  })
  const engine = new Engine({ store, channel: openChannel(config, store), approvers: () => loadConfig()?.approvers.map(a => a.id) ?? [], say: relay })
  const running = engine.run(quit.signal)
  const answered = answeredElsewhere(call)
  const parent = process.ppid
  // A new parent means Claude itself is gone.
  const watch = setInterval(() => { if (process.ppid !== parent || answered()) halt.abort() }, 1000)
  let r = opened
  try {
    r = await engine.settled(opened.id, halt.signal)
    // Someone answered in the terminal, or Claude is gone. A tap in that instant decides nothing.
    if (halt.signal.aborted) store.stop(r.id)
    const by = r.decision?.by.name
    const note = r.note ? ` Note: ${r.note.text}` : ''
    if (halt.signal.aborted) relay('Claude stopped waiting. Nothing was approved here.')
    else if (r.state === 'approved' && store.claim(r.id, { kind: 'used', at: Date.now() })) {
      process.stdout.write(hookOutput(call, described.question, { allow: true, choice: r.decision!.choice }))
    } else if (r.state === 'denied') {
      process.stdout.write(hookOutput(call, described.question, { allow: false, message: `${by} denied this in chat.${note || ' Do not retry it. Ask what to do instead.'}` }))
    } else if (r.state === 'expired' && values['deny-on-expiry']) {
      process.stdout.write(hookOutput(call, described.question, { allow: false, message: `Nobody answered within ${duration(ttl)}, so this was not run. Continue with work that needs no approval, or stop.` }))
    }
  } catch (error) {
    store.stop(opened.id)
    if (!(error instanceof ChannelError)) throw error
    relay(error.message)
  } finally { clearInterval(watch) }
  quit.abort()
  await running
  store.close()
  return EXIT.ok
}

const slackManifest = {
  display_information: { name: 'Workroom Relay', description: 'Approve waiting work, once, for the version you read' },
  features: { bot_user: { display_name: 'Workroom Relay', always_online: false } },
  oauth_config: { scopes: { bot: ['chat:write', 'files:write', 'users:read', 'channels:history', 'groups:history'] } },
  settings: { interactivity: { is_enabled: true }, event_subscriptions: { bot_events: ['message.channels', 'message.groups'] }, socket_mode_enabled: true, org_deploy_enabled: false },
}

const pairingCode = () => String(randomInt(0, 1e8)).padStart(8, '0')

async function init(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { slack: { type: 'boolean' } } })
  if (!process.stdin.isTTY && !process.env.WORKROOM_RELAY_INIT_NO_TTY) throw new InputError('init asks questions, so run it in a terminal. In CI, set the WORKROOM_RELAY_ variables from the README instead.')
  const previous = savedApprovers()
  const lines = createInterface({ input: process.stdin, output: process.stderr })
  // The iterator keeps lines that arrive early. question() drops them, so pasting both Slack tokens at once would hang.
  const typed = lines[Symbol.asyncIterator]()
  const ask = async (question: string): Promise<string> => {
    lines.setPrompt(question)
    lines.prompt()
    const line = await typed.next()
    if (line.done) throw new InputError('Setup stopped before it had an answer. Nothing was saved.')
    return line.value.trim()
  }
  const store = new Store(statePath())
  try {
    const limit = AbortSignal.timeout(10 * 60_000)
    let config
    if (values.slack) {
      err(`1. Create the app from this ready-made manifest, then choose Install to Workspace:\n   https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify(slackManifest))}\n`)
      const botToken = await ask('2. Paste the Bot User OAuth Token from OAuth & Permissions (xoxb-…): ')
      const appToken = await ask('3. Under Basic Information, create an app-level token with connections:write. Paste it (xapp-…): ')
      if (!botToken.startsWith('xoxb-') || !appToken.startsWith('xapp-')) throw new InputError('Those tokens are not the right kind. The first starts with xoxb- and the second with xapp-.')
      const code = pairingCode()
      err(`4. In the channel for approvals, send these two messages:\n   /invite @Workroom Relay\n   relay ${code}`)
      const slack = new Slack({ botToken, appToken, channel: '', ...(process.env.WORKROOM_RELAY_SLACK_API ? { api: process.env.WORKROOM_RELAY_SLACK_API } : {}) })
      const paired = await slack.pair(code, limit)
      config = { slack: { botToken, appToken, channel: paired.place }, approvers: [paired.actor] }
    } else {
      err('1. In Telegram, message @BotFather, send /newbot and follow its two questions. Use a new bot, not one another program reads.')
      const token = await ask('2. Paste the token BotFather gives you: ')
      if (!/^\d+:[A-Za-z0-9_-]{30,}$/.test(token)) throw new InputError('That is not a bot token. It looks like 123456789:AAE… and comes from @BotFather.')
      const telegram = new Telegram({ token, chat: '', offset: telegramOffset(store, token), ...(process.env.WORKROOM_RELAY_TELEGRAM_API ? { api: process.env.WORKROOM_RELAY_TELEGRAM_API } : {}) })
      const bot = await telegram.call('getMe', {})
      const code = pairingCode()
      err(`3. Open this link and tap Start:\n   https://t.me/${bot.username}?start=${code}\n   For a team group, use this one instead: https://t.me/${bot.username}?startgroup=${code}`)
      const paired = await telegram.pair(code, limit)
      config = { telegram: { token, chat: paired.place }, approvers: [paired.actor] }
      err(`   Connected to ${safeText(paired.placeName).text}. ${safeText(paired.actor.name).text} can approve.`)
    }
    // Running init again, for a new token or chat, keeps the people who were invited before.
    const mine = config.approvers[0]!
    const others = previous.filter(a => a.id !== mine.id && a.id.split(':')[0] === mine.id.split(':')[0])
    config.approvers.push(...others)
    const path = saveConfig(config)
    if (others.length) err(`   Still approvers from before: ${others.map(a => safeText(a.name).text).join(', ')}. Remove a name from the file to change that.`)
    err(`   Saved to ${path}. Only your user can read it.\n\n4. A test card is on its way. Tap Approve.`)
  } finally { lines.close(); store.close() }
  const code = await request('ask', ['Relay test card', '--body', 'If you can read this, Relay works. Your tap finishes the setup. Nothing else runs.', '--expires', '10m'])
  if (code === EXIT.ok || code === EXIT.denied) err('\nDone. Try it with a real command:\n   workroom-relay run "Deploy api" --file plan.txt -- ./deploy.sh')
  return code === EXIT.denied ? EXIT.ok : code
}

async function invite(): Promise<number> {
  const config = loadConfig()
  if (!config) throw new ConfigError('No chat is connected. Run workroom-relay init first.')
  const store = new Store(statePath())
  try {
    const me = `${process.pid}:invite`
    if (!store.lease(me, 11 * 60_000)) throw new InputError('Another Relay process is reading the chat. Stop workroom-relay serve, or wait for the open request to finish, then try again.')
    try {
      const code = pairingCode()
      const limit = AbortSignal.timeout(10 * 60_000)
      const channel = openChannel(config, store)
      if (channel instanceof Telegram) {
        const bot = await channel.call('getMe', {})
        err(`Send this link to one person. It works once, for 10 minutes:\n   https://t.me/${bot.username}?start=${code}\n   They must also be in the chat where Relay posts its cards.`)
      } else err(`Ask the person to post this in the approvals channel within 10 minutes:\n   relay ${code}`)
      // This process is the only reader for now, so it must also take the taps that arrive meanwhile.
      const engine = new Engine({ store, channel, approvers: () => loadConfig()?.approvers.map(a => a.id) ?? [], say: relay })
      const { actor } = await (channel as Telegram).pair(code, limit, u => engine.incoming(u))
      const name = safeText(actor.name).text
      if (process.env.WORKROOM_RELAY_APPROVERS) err(`This machine takes its approvers from WORKROOM_RELAY_APPROVERS. To let ${name} approve, add ${actor.id} to it.`)
      else {
        addApprover(actor)
        err(`${name} can now approve requests opened from this machine after this moment.`)
      }
    } finally { store.release(me) }
  } finally { store.close() }
  return EXIT.ok
}

async function serve(argv: string[]): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { smithers: { type: 'string', multiple: true }, expires: { type: 'string' }, every: { type: 'string' } } })
  const config = loadConfig()
  if (!config) throw new ConfigError('No chat is connected. Run workroom-relay init first.')
  const ttl = parseDuration(values.expires ?? '7d')
  const every = parseDuration(values.every ?? '5s')
  if (ttl === null || every === null) throw new InputError('Write --expires and --every as a number and a unit, such as 7d or 5s.')
  const store = new Store(statePath())
  const quit = new AbortController()
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(s, () => quit.abort())
  const engine = new Engine({ store, channel: openChannel(config, store), approvers: () => loadConfig()?.approvers.map(a => a.id) ?? [], say: relay })
  const watching = (values.smithers ?? []).map(dir => new Smithers({ store, dir, ttl, every, approvers: () => loadConfig()?.approvers.map(a => a.id) ?? [], say: relay }).run(quit.signal))
  relay(`serving ${config.telegram ? 'Telegram' : 'Slack'}${values.smithers ? ` for ${values.smithers.join(', ')}` : ''}. Press Ctrl-C to stop. Waiting requests stay open.`)
  await engine.run(quit.signal)
  quit.abort()
  await Promise.all(watching)
  store.close()
  if (engine.fatal) { relay(engine.fatal.message); return EXIT.unavailable }
  return EXIT.ok
}

function list(argv: string[]): number {
  const { values } = parseArgs({ args: argv, options: { json: { type: 'boolean' } } })
  const store = new Store(statePath())
  store.expire()
  const rows = store.list()
  if (values.json) process.stdout.write(`${JSON.stringify(rows.map(receipt), null, 2)}\n`)
  else if (!rows.length) process.stdout.write('No requests yet. Try workroom-relay ask "Is this working?"\n')
  else for (const r of rows) {
    const c = card(r, 4000, Date.now())
    process.stdout.write(`${r.id}  ${new Date(r.createdAt).toISOString().slice(0, 16).replace('T', ' ')}  ${shortVersion(r.digest)}  ${c.title}\n            ${c.status}\n`)
  }
  store.close()
  return EXIT.ok
}

function show(argv: string[]): number {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { json: { type: 'boolean' } } })
  if (positionals.length !== 1) throw new InputError('Give one request id. workroom-relay list shows them.')
  const store = new Store(statePath())
  try {
    store.expire()
    const r = store.get(positionals[0]!)
    if (!r) throw new InputError(`No request ${positionals[0]}. workroom-relay list shows recent ones.`)
    const events = store.events(r.id)
    if (values.json) process.stdout.write(`${JSON.stringify({ ...receipt(r), events }, null, 2)}\n`)
    else process.stdout.write(`${terminal(card(r, 1e9, Date.now()))}\n\n  Full version ${r.digest}\n\n  History\n${events.map(e => `  ${new Date(e.at).toISOString().slice(0, 19).replace('T', ' ')}  ${e.kind}${e.actor ? `  ${safeText(e.actor.name).text} (${e.actor.id})` : ''}${e.kind === 'note' && e.detail ? `  ${safeText(e.detail).text}` : ''}`).join('\n')}\n`)
  } finally { store.close() }
  return EXIT.ok
}

async function doctor(): Promise<number> {
  const config = loadConfig()
  if (!config) { err(`Not connected. No ${configPath()}. Run workroom-relay init.`); return EXIT.unavailable }
  const store = new Store(statePath())
  try {
    const channel = openChannel(config, store)
    if (channel instanceof Telegram) {
      const me = await channel.call('getMe', {})
      const hook = await channel.call('getWebhookInfo', {})
      if (hook?.url) { err(`@${me.username} sends its updates to a webhook, so Relay cannot read taps. Give Relay its own bot.`); return EXIT.unavailable }
      const chat = await channel.call('getChat', { chat_id: config.telegram!.chat })
      err(`Telegram  @${me.username} in ${safeText(chat.title ?? 'a private chat').text}`)
    } else {
      const slack = channel as Slack
      const me = await slack.call('auth.test', {})
      await slack.call('apps.connections.open', {}, config.slack!.appToken)
      err(`Slack     ${me.user} in ${me.team}, channel ${config.slack!.channel}`)
    }
    err(`Approvers ${config.approvers.map(a => `${safeText(a.name).text} (${a.id})`).join(', ')}\nState     ${statePath()}\nReady.`)
    return EXIT.ok
  } finally { store.close() }
}

async function main(argv: string[]): Promise<number> {
  const [verb, ...rest] = argv
  const own = rest.includes('--') ? rest.slice(0, rest.indexOf('--')) : rest
  if (own.includes('--help') || own.includes('-h')) { process.stdout.write(help); return EXIT.ok }
  switch (verb) {
    case 'ask': case 'run': return request(verb, rest)
    case 'claude': return claude(rest)
    case 'init': return init(rest)
    case 'invite': return invite()
    case 'serve': return serve(rest)
    case 'list': return list(rest)
    case 'show': return show(rest)
    case 'doctor': return doctor()
    case '--version': case 'version':
      process.stdout.write(`${JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version}\n`)
      return 0
    case undefined: case 'help': case '--help': case '-h': process.stdout.write(help); return 0
    default: throw new InputError(`There is no command "${verb}". Run workroom-relay --help.`)
  }
}

// `workroom-relay list | head` closes the pipe early. That is normal for a reader, and no reason to stop a waiting script.
process.stdout.on('error', error => { if ((error as NodeJS.ErrnoException).code === 'EPIPE') process.exit(141); throw error })
process.stderr.on('error', () => {})

// Success must be stated. If Relay ever stops without finishing, a script must not read that as approval.
process.exitCode = 70
main(process.argv.slice(2)).then(code => { process.exitCode = code }, error => {
  const known = error instanceof InputError || error instanceof ConfigError || String(error?.code).startsWith('ERR_PARSE_ARGS')
  if (error instanceof ChannelError || error instanceof ConfigError) { relay(error.message); process.exitCode = EXIT.unavailable }
  else if (known) { relay(error.message); process.exitCode = EXIT.usage }
  else if (error?.name === 'TimeoutError') { relay('timed out. Nothing was changed.'); process.exitCode = EXIT.unavailable }
  else if (error?.name === 'AbortError') { err(''); relay('stopped. Nothing was changed.'); process.exitCode = EXIT.interrupted }
  else { relay(`unexpected failure. Nothing was approved. ${error?.stack ?? error}`); process.exitCode = 70 }
  // The connection to the chat may still be open. Nothing may keep a script or Claude waiting after a failure.
  process.exit()
})

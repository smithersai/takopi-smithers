// The published Smithers CLI, a real durable run, the built Relay command and a stand-in for Telegram.
// npm run e2e:smithers   (installs @smthrs/cli in a temporary folder; needs no account and calls no model)
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { start, workspace, type Running } from '../cli.ts'
import { FakeTelegram, TOKEN, until } from '../fake-telegram.ts'

const version = process.env.SMTHRS_VERSION ?? '1.0.0-rc.29'
const ws = workspace()
const project = join(ws.dir, 'project')
const env = { ...process.env, HOME: ws.dir, PATH: `${join(project, 'node_modules/.bin')}:${process.env.PATH}` }
const run = (cmd: string, ...args: string[]) => execFileSync(cmd, args, { cwd: project, env, encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'pipe'] })
const smthrs = (...args: string[]) => JSON.parse(run('smthrs', ...args, '--json'))
let bot: FakeTelegram
let relay: Running

const flow = (name: string, request: string) => `import { Flow, HumanTask } from "@smthrs/flow"
import * as Schema from "effect/Schema"
export const layer = HumanTask.layer
export default Flow.make("${name}", {
  description: "Ask before shipping",
  payload: { build: Schema.String },
  success: Schema.Json,
  error: HumanTask.HumanTaskFailed,
  body: ({ build }) => HumanTask.action.call({ name: "${name}", ${request}, maxAttempts: 3 })
})
`

before(async () => {
  mkdirSync(project)
  run('git', 'init', '-q'); run('git', 'config', 'user.email', 'relay@example.com'); run('git', 'config', 'user.name', 'Relay')
  writeFileSync(join(project, 'package.json'), '{"private":true}')
  run('npm', 'install', '--no-audit', '--no-fund', `@smthrs/cli@${version}`, `@smthrs/flow@${version}`)
  run('smthrs', 'init', 'hello')
  for (const [name, request] of [['release', 'kind: "confirm", prompt: `Ship ${build}?`'], ['region', 'kind: "select", prompt: `Where does ${build} go first?`, options: ["us-east", "eu-west"]']] as const) {
    mkdirSync(join(project, '.smithers/flows', name), { recursive: true })
    writeFileSync(join(project, '.smithers/flows', name, 'flow.ts'), flow(name, request))
  }
  run('git', 'add', '-A'); run('git', 'commit', '-qm', 'flows')
  bot = await new FakeTelegram().start()
  relay = start(['serve', '--smithers', project, '--every', '1s'], {
    PATH: env.PATH, WORKROOM_RELAY_HOME: join(ws.dir, 'state'), WORKROOM_RELAY_TELEGRAM_API: bot.url, WORKROOM_RELAY_TELEGRAM_TOKEN: TOKEN,
    WORKROOM_RELAY_TELEGRAM_CHAT: '777', WORKROOM_RELAY_APPROVERS: 'telegram:42',
  }, ws.dir)
})
after(async () => { relay?.child.kill('SIGTERM'); await relay?.done; console.log(relay?.err()); await bot?.stop(); ws.clean() })

const launch = (name: string) => {
  const child = spawn('smthrs', ['flow', 'start', name, '--data', '{"build":"v1.4.0"}', '--wait', '--json'], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = ''
  child.stdout.on('data', d => { out += d }); child.stderr.on('data', d => { out += d })
  return { child, out: () => out, done: new Promise<number | null>(done => child.on('close', done)) }
}
const status = (flowId: string) => smthrs('runs', 'list').items.find((r: any) => r.flowId === flowId)?.status

for (const [name, card, button, value] of [['release', /Ship v1\.4\.0\?/, /^Approve/, 'true'], ['region', /Where does v1\.4\.0 go first\?/, /eu-west/, '"eu-west"']] as const) {
  test(`a real ${name} run waits, takes one answer from chat and completes`, { timeout: 150_000 }, async () => {
    const flow = launch(name)
    const sent = await bot.card(card, 100_000).catch(e => { throw new Error(`${e.message}\n${flow.out()}\n${relay.err()}`) })
    assert.equal(status(name), 'waiting-approval')
    bot.tap(sent, button)
    await until(() => /Smithers has the answer/.test(sent.text), 30_000, `the answer to be delivered; card: ${sent.text}`)
    await until(() => status(name) === 'completed', 60_000, `the run to complete; ${status(name)} ${flow.out().slice(-1500)}`)
    flow.child.kill()
    await flow.done
    const id = smthrs('runs', 'list').items.find((r: any) => r.flowId === name).runId
    assert.ok(run('smthrs', 'runs', 'output', id, '--json').includes(value))
    assert.equal(bot.messages.filter(m => card.test(m.text)).length, 1)
    console.log(sent.text)
  })
}

test('the approval commands accept the arguments Relay sends', { timeout: 60_000 }, () => {
  const plan = smthrs('flow', 'plan', 'release', '--data', '{"build":"v2"}')
  const payload = plan.approval ?? plan.plan?.approval
  assert.ok(payload?.target, JSON.stringify(plan).slice(0, 500))
  smthrs('approvals', 'approve', JSON.stringify(payload), '--scope', payload.scope)
  assert.throws(() => smthrs('approvals', 'deny', JSON.stringify(payload)), 'a decided plan cannot be decided again')
})

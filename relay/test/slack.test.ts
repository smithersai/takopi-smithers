import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { start, workspace, type Running } from './cli.ts'
import { Slack } from '../src/slack.ts'
import { until } from './fake-telegram.ts'

/** Enough of Slack for Socket Mode: a web API, one WebSocket and unmasked text frames from server to client. */
class FakeSlack {
  posts: any[] = []
  ephemerals: any[] = []
  uploads: string[] = []
  acks: string[] = []
  sockets: Socket[] = []
  /** Hangs up before saying hello. */
  rude = false
  private n = 1
  private server!: Server
  url = ''

  async start(): Promise<this> {
    this.server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      const raw = Buffer.concat(chunks).toString()
      const method = req.url!.split('/').pop()!
      const reply = (body: any) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
      if (method === 'upload') { this.uploads.push(raw); return reply({ ok: true }) }
      const token = req.headers.authorization
      if (token !== (method === 'apps.connections.open' ? 'Bearer xapp-test' : 'Bearer xoxb-test')) return reply({ ok: false, error: 'invalid_auth' })
      const body = req.headers['content-type']!.includes('urlencoded') ? Object.fromEntries(new URLSearchParams(raw)) : JSON.parse(raw || '{}')
      if (method === 'apps.connections.open') return reply({ ok: true, url: this.url.replace('http', 'ws') + '/link' })
      if (method === 'chat.postMessage') { const ts = `17.${this.n++}`; this.posts.push({ ...body, ts, edits: 0 }); return reply({ ok: true, ts }) }
      if (method === 'chat.update') {
        const m = this.posts.find(p => p.ts === body.ts)
        if (!m) return reply({ ok: false, error: 'message_not_found' })
        Object.assign(m, body, { edits: m.edits + 1 })
        return reply({ ok: true, ts: body.ts })
      }
      if (method === 'auth.test') return reply({ ok: true, user: 'relay', team: 'Analytical Engines' })
      if (method === 'users.info') return reply({ ok: true, user: { real_name: 'Ada Lovelace', name: 'ada' } })
      if (method === 'chat.postEphemeral') { this.ephemerals.push(body); return reply({ ok: true }) }
      if (method === 'files.getUploadURLExternal') return reply({ ok: true, upload_url: `${this.url}/upload`, file_id: 'F1' })
      if (method === 'files.completeUploadExternal') return reply({ ok: true })
      return reply({ ok: false, error: 'unknown_method' })
    })
    this.server.on('upgrade', (req, socket: Socket) => {
      const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64')
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
      this.sockets.push(socket)
      if (this.rude) { socket.end(Buffer.from([0x88, 0])); return }
      socket.on('error', () => {})
      socket.on('data', d => {
        // Client frames are masked and, in these tests, shorter than 126 bytes.
        for (let i = 0; i + 6 <= d.length;) {
          const op = d[i]! & 15, len = d[i + 1]! & 127, mask = d.subarray(i + 2, i + 6)
          const data = Buffer.from(d.subarray(i + 6, i + 6 + len).map((b, k) => b ^ mask[k % 4]!))
          if (op === 1) this.acks.push(JSON.parse(data.toString()).envelope_id)
          if (op === 8) { socket.end(Buffer.from([0x88, 0])) }
          i += 6 + len
        }
      })
      this.send(socket, { type: 'hello' })
    })
    await new Promise<void>(done => this.server.listen(0, '127.0.0.1', done))
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
    return this
  }

  send(socket: Socket, message: any): void {
    const data = Buffer.from(JSON.stringify(message))
    const head = data.length < 126 ? Buffer.from([0x81, data.length]) : Buffer.from([0x81, 126, data.length >> 8, data.length & 255])
    socket.write(Buffer.concat([head, data]))
  }

  tap(post: any, label: RegExp, user = 'U42'): string {
    const button = post.blocks.find((b: any) => b.type === 'actions').elements.find((e: any) => label.test(e.text.text))
    const envelope_id = `e${this.n++}`
    this.send(this.sockets.at(-1)!, { envelope_id, type: 'interactive', payload: { type: 'block_actions', user: { id: user, name: 'ada' }, channel: { id: 'C1' }, container: { message_ts: post.ts }, actions: [{ value: button.value }] } })
    return envelope_id
  }

  text = (p: any): string => JSON.stringify(p.blocks)
  async stop(): Promise<void> { for (const s of this.sockets) s.destroy(); this.server.closeAllConnections(); await new Promise(done => this.server.close(done)) }
}

let slack: FakeSlack
let ws: ReturnType<typeof workspace>
let env: Record<string, string>
let live: Running[]
beforeEach(async () => {
  slack = await new FakeSlack().start()
  ws = workspace()
  live = []
  env = {
    WORKROOM_RELAY_HOME: join(ws.dir, 'state'), WORKROOM_RELAY_SLACK_API: slack.url, WORKROOM_RELAY_SLACK_BOT_TOKEN: 'xoxb-test',
    WORKROOM_RELAY_SLACK_APP_TOKEN: 'xapp-test', WORKROOM_RELAY_SLACK_CHANNEL: 'C1', WORKROOM_RELAY_APPROVERS: 'slack:U42',
  }
})
afterEach(async () => { for (const r of live) r.child.kill('SIGKILL'); await slack.stop(); ws.clean() })
const go = (...args: string[]) => { const r = start(args, env, ws.dir); live.push(r); return r }

test('one Slack tap runs the command, and Slack is acknowledged', async () => {
  const r = go('run', 'Deploy api', '--body', 'replace api-7', '--', 'touch', 'ran')
  const post = await until(() => slack.posts[0])
  await until(() => slack.sockets.length)
  assert.match(slack.text(post), /replace api-7/)
  const id = slack.tap(post, /^Approve [0-9a-f]{8}$/)
  assert.equal(await r.done, 0)
  assert.ok(existsSync(join(ws.dir, 'ran')))
  assert.ok(slack.acks.includes(id))
  assert.match(slack.text(post), /Approved by ada .*Finished in/)
  assert.ok(!post.blocks.some((b: any) => b.type === 'actions'))
})

test('an outsider in the channel cannot decide', async () => {
  const r = go('ask', 'Ship it?')
  const post = await until(() => slack.posts[0])
  await until(() => slack.sockets.length)
  slack.tap(post, /Approve/, 'U666')
  assert.match((await until(() => slack.ephemerals[0])).text, /not an approver/)
  slack.tap(post, /Deny/)
  assert.equal(await r.done, 10)
})

test('a refreshed Slack connection keeps working', async () => {
  const r = go('ask', 'Ship it?')
  const post = await until(() => slack.posts[0])
  await until(() => slack.sockets.length === 1)
  slack.send(slack.sockets[0]!, { type: 'disconnect', reason: 'refresh_requested' })
  await until(() => slack.sockets.length === 2)
  slack.tap(post, /Approve/)
  assert.equal(await r.done, 0)
})

test('a connection is replaced before it can go stale, and the old one still delivers', async () => {
  const relay = new Slack({ botToken: 'xoxb-test', appToken: 'xapp-test', channel: 'C1', api: slack.url, renewMs: 150 })
  const stop = new AbortController()
  const got: string[] = []
  const running = relay.receive(async u => { got.push(`${u.actor.name}: ${u.kind === 'tap' ? u.data : u.text}`) }, stop.signal)
  await until(() => slack.sockets.length >= 2)
  assert.ok(!slack.sockets[0]!.destroyed)
  slack.send(slack.sockets[0]!, { envelope_id: 'late', type: 'interactive', payload: { type: 'block_actions', user: { id: 'U42', name: 'ada' }, channel: { id: 'C1' }, container: { message_ts: '1' }, actions: [{ value: 'tapped' }] } })
  slack.send(slack.sockets[1]!, { envelope_id: 'note', type: 'events_api', payload: { event: { type: 'message', user: 'U42', channel: 'C1', ts: '2', thread_ts: '1', text: 'careful' } } })
  await until(() => slack.acks.includes('late') && slack.acks.includes('note'))
  assert.deepEqual(got.sort(), ['Ada Lovelace: careful', 'ada: tapped'])
  stop.abort()
  await running
})

test('a connection that Slack drops at once is retried with a pause', async () => {
  slack.rude = true
  const relay = new Slack({ botToken: 'xoxb-test', appToken: 'xapp-test', channel: 'C1', api: slack.url })
  await assert.rejects(relay.receive(async () => {}, AbortSignal.timeout(2000)), { kind: 'retry' })
  assert.equal(slack.sockets.length, 1)
})

test('taps still count while someone is being invited', async () => {
  const relay = new Slack({ botToken: 'xoxb-test', appToken: 'xapp-test', channel: 'C1', api: slack.url })
  const got: string[] = []
  const paired = relay.pair('12345678', AbortSignal.timeout(5000), async u => { got.push(u.kind) })
  await until(() => slack.sockets.length)
  slack.send(slack.sockets[0]!, { envelope_id: 'a', type: 'interactive', payload: { type: 'block_actions', user: { id: 'U42', name: 'ada' }, channel: { id: 'C1' }, container: { message_ts: '1' }, actions: [{ value: 'tapped' }] } })
  slack.send(slack.sockets[0]!, { envelope_id: 'b', type: 'events_api', payload: { event: { type: 'message', user: 'U7', channel: 'C1', ts: '2', text: 'relay 12345678' } } })
  assert.equal((await paired).actor.id, 'slack:U7')
  assert.deepEqual(got, ['tap'])
})

test('stopping while a connection is being opened does not wait for it', async () => {
  const relay = new Slack({ botToken: 'xoxb-test', appToken: 'xapp-test', channel: 'C1', api: slack.url })
  const stop = new AbortController()
  const running = relay.receive(async () => {}, stop.signal)
  stop.abort()
  await Promise.race([running, new Promise((_, fail) => setTimeout(() => fail(new Error('still connected')), 3000).unref())])
  assert.equal(slack.sockets.length, 0)
})

test('init --slack pairs the person who posts the code, then proves the loop with a test card', async () => {
  for (const k of Object.keys(env)) if (!/_HOME$|_API$/.test(k)) delete env[k]
  env.WORKROOM_RELAY_INIT_NO_TTY = '1'
  const r = start(['init', '--slack'], env, ws.dir, 'xoxb-test\nxapp-test\n')
  live.push(r)
  const code = await until(() => /relay (\d{8})/.exec(r.err())?.[1])
  const manifest = JSON.parse(decodeURIComponent(/manifest_json=(\S+)/.exec(r.err())![1]!))
  assert.equal(manifest.settings.socket_mode_enabled, true)
  await until(() => slack.sockets.length)
  const say = (user: string, text: string) => slack.send(slack.sockets[0]!, { envelope_id: `${user}${text}`, type: 'events_api', payload: { event: { type: 'message', user, channel: 'C1', ts: '1', text } } })
  say('U666', 'relay 00000000')
  say('U42', `relay ${code}`)
  const post = await until(() => slack.posts[0])
  assert.match(slack.text(post), /Relay test card/)
  await until(() => slack.sockets.length === 2)
  slack.tap(post, /Approve/)
  assert.equal(await r.done, 0)
  const config = JSON.parse(readFileSync(join(ws.dir, 'state', 'config.json'), 'utf8'))
  assert.deepEqual(config, { slack: { botToken: 'xoxb-test', appToken: 'xapp-test', channel: 'C1' }, approvers: [{ id: 'slack:U42', name: 'Ada Lovelace' }] })
})

test('init stops with a reason when its input ends early', async () => {
  for (const k of Object.keys(env)) if (!/_HOME$|_API$/.test(k)) delete env[k]
  env.WORKROOM_RELAY_INIT_NO_TTY = '1'
  const r = start(['init', '--slack'], env, ws.dir, 'xoxb-test\n')
  live.push(r)
  assert.equal(await r.done, 2)
  assert.match(r.err(), /Setup stopped before it had an answer\. Nothing was saved\./)
  assert.equal(existsSync(join(ws.dir, 'state', 'config.json')), false)
})

test('doctor checks both Slack tokens', async () => {
  const good = go('doctor')
  assert.equal(await good.done, 0, good.err())
  assert.match(good.err(), /relay in Analytical Engines, channel C1[\s\S]*Ready\./)
  env.WORKROOM_RELAY_SLACK_APP_TOKEN = 'xapp-old'
  const bad = go('doctor')
  assert.equal(await bad.done, 69)
  assert.match(bad.err(), /Slack rejected a token/)
  assert.doesNotMatch(bad.err(), /Ready|xapp-old/)
})

test('long text is uploaded in full before the card is posted', async () => {
  writeFileSync(join(ws.dir, 'plan.txt'), Array.from({ length: 900 }, (_, i) => `line ${i}`).join('\n'))
  const r = go('ask', 'Ship it?', '--file', 'plan.txt')
  const post = await until(() => slack.posts[0])
  await until(() => slack.sockets.length)
  assert.match(slack.uploads[0]!, /line 899/)
  slack.tap(post, /Deny/)
  assert.equal(await r.done, 10)
})

import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const cli = process.env.RELAY_CLI ?? new URL('../bin.js', import.meta.url).pathname

export interface Running { child: ChildProcess; out: () => string; err: () => string; done: Promise<number | null> }

export function start(args: string[], env: Record<string, string>, cwd: string, stdin?: string): Running {
  const child = spawn(process.execPath, [cli, ...args], { cwd, env: { PATH: process.env.PATH!, HOME: cwd, ...env }, stdio: ['pipe', 'pipe', 'pipe'] })
  let out = '', err = ''
  child.stdout!.on('data', d => { out += d })
  child.stderr!.on('data', d => { err += d })
  child.stdin!.on('error', () => {})
  if (stdin !== undefined) child.stdin!.end(stdin); else child.stdin!.end()
  return { child, out: () => out, err: () => err, done: new Promise(done => child.on('close', code => done(code))) }
}

export function workspace(): { dir: string; clean: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'relay-'))
  return { dir, clean: () => rmSync(dir, { recursive: true, force: true }) }
}

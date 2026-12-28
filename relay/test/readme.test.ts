// The README against the program: every command, option, variable and exit code it names must exist.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { start, workspace } from './cli.ts'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const readme = read('../README.md')
const source = ['cli', 'config'].map(f => read(`../src/${f}.ts`)).join('\n')
const ws = workspace()
const help = start(['--help'], {}, ws.dir)

test('every command and option in the README is in the help text', async () => {
  assert.equal(await help.done, 0)
  const code = [...readme.matchAll(/```bash\n([\s\S]*?)```|`([^`\n]+)`/g)].map(m => m[1] ?? m[2]!)
  const lines = code.flatMap(c => c.split('\n')).filter(l => /workroom-relay |^--/.test(l)).map(l => l.split(' -- ')[0]!)
  const options = new Set(lines.flatMap(l => l.match(/(?<=^|\s)--[a-z][a-z-]*/g) ?? []))
  const commands = new Set(lines.flatMap(l => [...l.matchAll(/workroom-relay ([a-z]+)/g)].map(m => m[1]!)))
  assert.ok(options.size >= 10 && commands.size >= 8, `${[...options]} ${[...commands]}`)
  for (const o of options) assert.ok(help.out().includes(o), `${o} is not in the help text`)
  for (const c of commands) assert.ok(help.out().includes(`workroom-relay ${c}`), `${c} is not in the help text`)
  ws.clean()
})

test('every variable in the README is read, and every one Relay needs in CI is documented', () => {
  const named = new Set(readme.match(/WORKROOM_RELAY_[A-Z_]*[A-Z]/g))
  for (const v of named) assert.ok(source.includes(v), v)
  for (const v of source.match(/WORKROOM_RELAY_[A-Z_]*[A-Z]/g)!) if (!/_API$|NO_TTY$/.test(v)) assert.ok(named.has(v), `${v} is not in the README`)
})

test('the exit codes in the README are the ones Relay uses', () => {
  const used = new Set(/const EXIT = \{([^}]+)\}/.exec(source)![1]!.match(/\d+/g))
  const table = readme.split('## What happens when')[1]!.split('\n## ')[0]!
  const named = new Set([...table.matchAll(/\| (?:[^|]*\b)?(\d+) \|$/gm)].map(m => m[1]!))
  assert.deepEqual([...named].sort(), [...used].sort())
})

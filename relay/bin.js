#!/usr/bin/env node
// A checkout runs its source directly, so it needs no build. The npm package carries only the build.
import { existsSync } from 'node:fs'

// Node 22 announces that SQLite and type stripping are new. That would land in the middle of a script's own output.
const emitWarning = process.emitWarning
process.emitWarning = (warning, ...rest) => {
  if (!/SQLite|Type Stripping/i.test(String(warning?.message ?? warning))) emitWarning.call(process, warning, ...rest)
}

const source = new URL('./src/cli.ts', import.meta.url)
await import(existsSync(source) ? source.href : new URL('./dist/cli.js', import.meta.url).href)

// Turns command-line input into the exact thing under review, and checks later that it is still the same thing.
import { spawnSync } from 'node:child_process'
import { lstatSync, readFileSync, readlinkSync, statSync } from 'node:fs'
import { hostname } from 'node:os'
import { basename, isAbsolute, resolve } from 'node:path'
import { digestOf, sha256, type Subject, type SubjectFile } from './subject.ts'
import { isPlain } from './text.ts'

export interface Spec {
  title: string
  body: string
  /** Shown on the card and pinned. */
  show: string[]
  /** Pinned by content without being shown. For plans and binaries. */
  pin: string[]
  git: boolean
  choices: string[]
  command: string[] | null
}

export class InputError extends Error {}

const maxShown = 5_000_000

function file(path: string, show: boolean): SubjectFile {
  let data: Buffer
  try { data = readFileSync(path) } catch (error) {
    throw new InputError(`${path} cannot be read (${(error as NodeJS.ErrnoException).code}).`)
  }
  const out: SubjectFile = { path, sha256: sha256(data), bytes: data.length }
  if (!show) return out
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data) } catch {
    throw new InputError(`${path} is not text, so nobody can review it. Use --file for a readable plan and --pin ${path} for the binary.`)
  }
  if (data.length > maxShown) throw new InputError(`${path} is ${Math.round(data.length / 1e6)} MB. A person cannot review that in chat. Pass a shorter summary with --file and pin the full file with --pin.`)
  return { ...out, text }
}

function git(): Subject['git'] {
  const run = (...args: string[]) => {
    const r = spawnSync('git', args, { maxBuffer: 1 << 28 })
    if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') throw new InputError('--git needs the git command, and it is not installed.')
    if ((r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOBUFS') throw new InputError('--git found more than 256 MB of uncommitted changes. Commit them first.')
    if (r.status !== 0) throw new InputError('--git needs a Git repository with at least one commit.')
    return r.stdout
  }
  const commit = run('rev-parse', '--verify', 'HEAD^{commit}').toString().trim()
  const root = run('rev-parse', '--show-toplevel').toString().replace(/\n$/, '')
  const changes = run('-C', root, 'diff', '--binary', '--no-ext-diff', '--no-textconv', '--submodule=short', '--ignore-submodules=none', 'HEAD')
  // Git reports only that a submodule is dirty, so an edit after approval would look the same as the approved one.
  if (/^\+Subproject commit [0-9a-f]+-dirty$/m.test(changes.toString('latin1'))) throw new InputError('A submodule has uncommitted changes, and --git cannot cover those. Commit them first.')
  const untracked = run('-C', root, 'ls-files', '--others', '--exclude-standard', '-z').toString().split('\0').filter(Boolean).sort()
  if (!changes.length && !untracked.length) return { commit, dirty: null }
  const extra = untracked.map(p => {
    if (p.endsWith('/')) throw new InputError(`${p} is a separate Git repository inside this one, and --git cannot cover it. Add it to .gitignore, or leave out --git and pin its files with --pin.`)
    try {
      const at = `${root}/${p}`, s = lstatSync(at)
      return s.isSymbolicLink() ? [p, 'link', readlinkSync(at)] : [p, s.mode & 0o111 ? 'executable' : 'file', sha256(readFileSync(at))]
    } catch (error) { throw new InputError(`--git cannot read the untracked file ${p} (${(error as NodeJS.ErrnoException).code}). Fix it or add it to .gitignore.`) }
  })
  return { commit, dirty: sha256(JSON.stringify([sha256(changes), extra])) }
}

/** A command such as ./deploy.sh names a script, and the text of the command says nothing about what is in it. */
function script(spec: Spec): string[] {
  const path = spec.command?.[0]
  if (!path?.includes('/') || isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isFile()) return []
  return [...spec.show, ...spec.pin].some(p => resolve(p) === resolve(path)) ? [] : [path]
}

export function buildSubject(spec: Spec): Subject {
  const title = spec.title.replace(/\s+/g, ' ').trim()
  if (!title) throw new InputError('Give the request a title, such as "Deploy api to production".')
  if (title.length > 150) throw new InputError('Keep the title under 150 characters. Put the detail in --body or --file.')
  if (spec.choices.length > 8) throw new InputError('Offer at most 8 choices.')
  if (new Set(spec.choices).size !== spec.choices.length || spec.choices.some(c => !c.trim() || c.length > 60)) throw new InputError('Choices must be different from each other, not empty, and at most 60 characters.')
  if (!spec.choices.every(isPlain)) throw new InputError('Choices become buttons, so they cannot hold hidden characters or secrets.')
  return {
    title, body: spec.body, files: [...spec.show.map(p => file(p, true)), ...[...spec.pin, ...script(spec)].map(p => file(p, false))],
    command: spec.command, git: spec.git ? git() : null, choices: spec.choices, external: null,
  }
}

/** Names what differs, or returns null when nothing does. */
export function changedSince(approved: Subject, spec: Spec): string | null {
  let current: Subject
  try { current = buildSubject(spec) } catch (error) {
    if (error instanceof InputError) return error.message
    throw error
  }
  for (const [i, f] of approved.files.entries()) if (current.files[i]?.sha256 !== f.sha256) return `${f.path} changed after it was approved.`
  if (current.git?.commit !== approved.git?.commit) return `HEAD moved from ${approved.git?.commit.slice(0, 12)} to ${current.git?.commit.slice(0, 12)} after it was approved.`
  if (current.git?.dirty !== approved.git?.dirty) return 'Uncommitted changes in the repository are different from the approved ones.'
  return digestOf(current) === digestOf(approved) ? null : 'The request changed after it was approved.'
}

export const origin = (): string => `${basename(process.cwd())} on ${hostname()}`

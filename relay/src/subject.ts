// What a person is asked to approve, and the digest that names exactly that.
import { createHash } from 'node:crypto'

export interface SubjectFile {
  path: string
  sha256: string
  bytes: number
  /** Text shown to the reviewer. Absent for binary files and for files that are pinned without being shown. */
  text?: string
}

export interface Subject {
  title: string
  /** Free text from the caller, such as a plan or a summary. */
  body: string
  files: SubjectFile[]
  /** The exact argv that runs after approval, or null when the caller acts on the answer itself. */
  command: string[] | null
  /** Commit, and a digest of uncommitted changes when there are any. */
  git: { commit: string; dirty: string | null } | null
  choices: string[]
  /** Set when another system already pinned the request. */
  external: string | null
}

export const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex')

/**
 * The digest covers every field a reviewer sees and every byte that is pinned.
 * Text is covered through each file's sha256, so the card can shorten text without weakening the digest.
 */
export function digestOf(s: Subject): string {
  return sha256(JSON.stringify([
    'workroom-relay/1',
    s.title,
    s.body,
    s.files.map(f => [f.path, f.sha256, f.bytes]),
    s.command,
    s.git && [s.git.commit, s.git.dirty],
    s.choices,
    s.external,
  ]))
}

export const shortVersion = (digest: string): string => digest.replace(/^sha256:/, '').slice(0, 8)

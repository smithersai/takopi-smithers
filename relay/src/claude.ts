// Answers Claude Code's permission prompts. Claude holds the exact tool call while its hook runs, and an approval lets
// that call go ahead, so the call that runs is the call that was read.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import type { Subject } from './subject.ts'
import { isPlain } from './text.ts'

export interface Call { session: string; transcript: string; cwd: string; tool: string; input: Record<string, any> }

const object = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v)

export function parseCall(stdin: string): Call | null {
  let v: unknown
  try { v = JSON.parse(stdin) } catch { return null }
  if (!object(v) || v.hook_event_name !== 'PermissionRequest') return null
  if (typeof v.tool_name !== 'string' || !object(v.tool_input)) return null
  return { session: String(v.session_id ?? ''), transcript: String(v.transcript_path ?? ''), cwd: String(v.cwd ?? process.cwd()), tool: v.tool_name, input: v.tool_input }
}

const lines = (mark: string, text: unknown) => String(text).split('\n').map(l => `${mark}${l}`).join('\n')

/** Everything Claude would act on appears on the card. Known tools only get a friendlier order. */
export function describe(c: Call): { subject: Subject; question: string | null } | null {
  const rest = { ...c.input }
  const take = (k: string) => { const v = rest[k]; delete rest[k]; return v }
  const parts: string[] = []
  let title = `Claude wants to use ${c.tool}`
  let choices: string[] = []
  let question: string | null = null
  switch (c.tool) {
    case 'Bash': case 'PowerShell': {
      title = 'Claude wants to run a command'
      parts.push(String(take('command') ?? ''))
      const why = take('description')
      if (why) parts.push(`Claude says: ${why}`)
      break
    }
    case 'Edit': {
      const path = take('file_path')
      title = `Claude wants to edit ${short(path, c.cwd)}`
      parts.push(`${path}\n${lines('- ', take('old_string') ?? '')}\n${lines('+ ', take('new_string') ?? '')}`)
      break
    }
    case 'Write': {
      const path = take('file_path')
      title = `Claude wants to write ${short(path, c.cwd)}`
      parts.push(`${path}\n${lines('+ ', take('content') ?? '')}`)
      break
    }
    case 'ExitPlanMode':
      title = 'Claude has a plan to approve'
      if (typeof rest.plan === 'string') parts.push(take('plan'))
      break
    case 'AskUserQuestion': {
      const asked = rest.questions
      const q = Array.isArray(asked) && asked.length === 1 ? asked[0] : null
      const labels = Array.isArray(q?.options) ? q.options.map((o: any) => o?.label) : []
      // Several questions, several answers or long labels do not fit on buttons. Claude asks in the terminal instead.
      if (!q || q.multiSelect || typeof q.question !== 'string' || !labels.length || labels.length > 8 || labels.some((l: unknown) => typeof l !== 'string' || !l.trim() || l.length > 60 || !isPlain(l)) || new Set(labels).size !== labels.length) return null
      take('questions')
      title = 'Claude has a question'
      question = q.question
      choices = labels
      parts.push([q.question, ...q.options.map((o: any) => `${o.label}${o.description ? `: ${o.description}` : ''}`)].join('\n'))
      for (const o of q.options) if (o.preview) parts.push(`Preview of ${o.label}:\n${o.preview}`)
    }
  }
  for (const [k, v] of Object.entries(rest)) parts.push(`${k}: ${typeof v === 'string' ? v : JSON.stringify(v, null, 2)}`)
  return {
    question,
    subject: {
      title: title.slice(0, 150), body: parts.join('\n\n'), files: [], command: null, git: null, choices,
      external: JSON.stringify([c.tool, c.cwd, c.input]),
    },
  }
}

const short = (path: unknown, cwd: string): string => {
  const p = String(path ?? 'a file')
  return p.startsWith(`${cwd}/`) ? p.slice(cwd.length + 1) : p
}

export type Reply = { allow: true; choice: string | null } | { allow: false; message: string }

/** What the hook prints. Printing nothing leaves the decision to Claude's own prompt. */
export function hookOutput(c: Call, question: string | null, reply: Reply): string {
  // Input that comes back is checked against the `ask` rules again, which would undo the approval. Only these two tools
  // need it.
  const updatedInput = !reply.allow ? undefined
    : question !== null ? { ...c.input, answers: { [question]: reply.choice } }
    : c.tool === 'ExitPlanMode' ? c.input : undefined
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: reply.allow ? { behavior: 'allow', updatedInput } : { behavior: 'deny', message: reply.message } },
  })
}

const tail = 4_000_000

/**
 * Tells whether the call was answered in the terminal. Claude stops the hook after a no there, but not after a yes. The
 * session transcript is the only place a yes shows, once the call has a result. If its format ever changes, the card
 * simply stays open until it expires.
 */
export function answeredElsewhere(c: Call): () => boolean {
  // The held call was written a moment ago, so the end of a long transcript is enough.
  let position = -1, partial = ''
  const calls = new Map<string, boolean>()
  const read = () => {
    let fd: number
    try { fd = openSync(c.transcript, 'r') } catch { return }
    try {
      const { size } = fstatSync(fd)
      if (position < 0) position = Math.max(0, size - tail)
      const chunk = Buffer.alloc(Math.max(0, size - position))
      position += readSync(fd, chunk, 0, chunk.length, position)
      const lines = (partial + chunk.toString('latin1')).split('\n')
      partial = lines.pop()!
      for (const line of lines) {
        if (!line.includes('tool_use')) continue
        let blocks: unknown
        try { blocks = JSON.parse(Buffer.from(line, 'latin1').toString('utf8'))?.message?.content } catch { continue }
        for (const b of Array.isArray(blocks) ? blocks : []) {
          if (b?.type === 'tool_use' && b.name === c.tool && isDeepStrictEqual(b.input, c.input)) calls.set(b.id, false)
          if (b?.type === 'tool_result' && calls.has(b.tool_use_id)) calls.set(b.tool_use_id, true)
        }
      }
    } finally { closeSync(fd) }
  }
  read()
  // The same call may have run earlier in the session.
  for (const [id, done] of calls) if (done) calls.delete(id)
  return () => { read(); return calls.size > 0 && [...calls.values()].every(Boolean) }
}

// Claude Code starts in auto mode, which settles most prompts by itself. A call that matches an `ask` rule always prompts,
// and the terminal keeps that prompt if this hook fails, so a broken Relay can never let one through.
export const settings = JSON.stringify({
  permissions: { ask: ['git push', 'gh pr merge', 'npm publish', 'terraform apply', 'kubectl apply', 'kubectl delete'].map(c => `Bash(${c} *)`) },
  hooks: { PermissionRequest: [{ hooks: [{ type: 'command', command: 'workroom-relay claude --expires 55m', timeout: 3600 }] }] },
}, null, 2)

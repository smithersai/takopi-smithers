import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Channel } from './channel.ts'
import { Slack } from './slack.ts'
import type { Actor, Store } from './store.ts'
import { Telegram } from './telegram.ts'

export interface Config {
  telegram?: { token: string; chat: string }
  slack?: { botToken: string; appToken: string; channel: string }
  approvers: Actor[]
}

type Env = Record<string, string | undefined>

export const home = (env: Env = process.env): string => env.WORKROOM_RELAY_HOME || join(homedir(), '.workroom-relay')
export const configPath = (env: Env = process.env): string => join(home(env), 'config.json')
export const statePath = (env: Env = process.env): string => join(home(env), 'relay.db')

export class ConfigError extends Error {}

/** Environment variables win, so a CI job can run without a file. Returns null when nothing is configured. */
export function loadConfig(env: Env = process.env): Config | null {
  let file: Config | null = null
  try {
    file = JSON.parse(readFileSync(configPath(env), 'utf8')) as Config
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new ConfigError(`${configPath(env)} cannot be read as JSON. Fix it, or run workroom-relay init again.`)
  }
  const config: Config = { ...file, approvers: file?.approvers ?? [] }
  if (env.WORKROOM_RELAY_APPROVERS) config.approvers = env.WORKROOM_RELAY_APPROVERS.split(',').map(id => ({ id: id.trim(), name: id.trim() })).filter(a => a.id)
  if (env.WORKROOM_RELAY_TELEGRAM_TOKEN) {
    config.telegram = { token: env.WORKROOM_RELAY_TELEGRAM_TOKEN, chat: env.WORKROOM_RELAY_TELEGRAM_CHAT ?? config.telegram?.chat ?? '' }
    delete config.slack
  } else if (env.WORKROOM_RELAY_SLACK_BOT_TOKEN && env.WORKROOM_RELAY_SLACK_APP_TOKEN) {
    config.slack = { botToken: env.WORKROOM_RELAY_SLACK_BOT_TOKEN, appToken: env.WORKROOM_RELAY_SLACK_APP_TOKEN, channel: env.WORKROOM_RELAY_SLACK_CHANNEL ?? config.slack?.channel ?? '' }
    delete config.telegram
  }
  if (!config.telegram && !config.slack) return null
  if (config.telegram && config.slack) throw new ConfigError('Both Telegram and Slack are configured. Keep one, or run workroom-relay init again.')
  if (config.telegram && !/^-?\d+$/.test(config.telegram.chat)) throw new ConfigError('The Telegram chat id is missing or is not a number. Set WORKROOM_RELAY_TELEGRAM_CHAT, or run workroom-relay init.')
  if (config.slack && !config.slack.channel) throw new ConfigError('The Slack channel id is missing. Set WORKROOM_RELAY_SLACK_CHANNEL, or run workroom-relay init.')
  const prefix = config.telegram ? 'telegram:' : 'slack:'
  const usable = config.approvers.filter(a => a.id.startsWith(prefix))
  if (!usable.length) throw new ConfigError(`Nobody can approve. Add an approver such as ${prefix}${config.telegram ? '123456789' : 'U0123ABCD'}, or run workroom-relay init.`)
  return { ...config, approvers: usable }
}

/** The approvers in the file, whatever state the rest of it is in. */
export function savedApprovers(env: Env = process.env): Actor[] {
  try {
    const { approvers } = JSON.parse(readFileSync(configPath(env), 'utf8'))
    return Array.isArray(approvers) ? approvers.filter(a => typeof a?.id === 'string' && typeof a?.name === 'string') : []
  } catch { return [] }
}

/** Changes only the approvers. Values that came from the environment, such as a token, never reach the file. */
export function addApprover(actor: Actor, env: Env = process.env): void {
  let file = {}
  try { file = JSON.parse(readFileSync(configPath(env), 'utf8')) } catch {}
  const approvers = savedApprovers(env)
  if (!approvers.some(a => a.id === actor.id)) saveConfig({ ...file, approvers: [...approvers, actor] }, env)
}

export function saveConfig(config: Config, env: Env = process.env): string {
  const path = configPath(env)
  mkdirSync(home(env), { recursive: true, mode: 0o700 })
  const next = `${path}.${process.pid}.tmp`
  writeFileSync(next, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 })
  chmodSync(next, 0o600)
  renameSync(next, path)
  return path
}

/** Kept per bot. Positions from one bot mean nothing to another and would skip its messages. */
export function telegramOffset(store: Store, token: string) {
  const key = `telegram.offset.${token.split(':')[0]}`
  return { get: () => Number(store.meta(key) ?? 0), set: (v: number) => store.setMeta(key, String(v)) }
}

export function openChannel(config: Config, store: Store, env: Env = process.env): Channel {
  if (config.telegram) return new Telegram({ ...config.telegram, offset: telegramOffset(store, config.telegram.token), ...(env.WORKROOM_RELAY_TELEGRAM_API ? { api: env.WORKROOM_RELAY_TELEGRAM_API } : {}) })
  return new Slack({ ...config.slack!, ...(env.WORKROOM_RELAY_SLACK_API ? { api: env.WORKROOM_RELAY_SLACK_API } : {}) })
}

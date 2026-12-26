import type { Account, Script } from '../execution.ts'
import type { NoticeTemplate } from './template.ts'
import { levelRank, type NoticeContext, type NoticeLevel, type NoticeSpec } from './types.ts'

/** Saved in the notification center's store, collection 'notification-rules', id 'rules' (docs/contracts/notifications.md §2.6). */
export const rulesCollection = 'notification-rules'
export const rulesId = 'rules'

export type ChannelRoute = {
  enabled: boolean
  /** Lowest level pushed. 'error' and 'warning' replace "failure only". */
  minLevel: NoticeLevel
  /** Per kind: push whatever the level ('always') or never ('never'). Missing means "by level". */
  overrides: Record<string, 'always' | 'never'>
  /** Within a queue, skip per-account `host:run.finished` and rely on `host:queue.finished`. */
  queueDigest: boolean
  /** Title and body of everything this channel sends by the rules or to an account (§2.7). Missing means the default text. */
  template?: NoticeTemplate
}

/** Seven days, in minutes. */
export const cooldownMax = 7 * 24 * 60

export type NotificationRules = {
  /** Global switch per kind for shared channels (every route for freeform kinds). Missing means the catalog default. */
  kinds: Record<string, boolean>
  /** Missing means `defaultRoute`. */
  channels: Record<string, ChannelRoute>
  /** Minutes per kind in which the same notice is pushed once to each channel (§2.6). Missing means no cooldown. */
  cooldowns: Record<string, number>
}

export const defaultRoute: Readonly<ChannelRoute> = Object.freeze({ enabled: true, minLevel: 'info', overrides: Object.freeze({}) as Record<string, never>, queueDigest: false })

export function channelRoute(rules: NotificationRules, channel: string): ChannelRoute {
  return rules.channels[channel] ?? defaultRoute
}

/** Whether a kind goes to shared channels when the user has not said otherwise. */
export const sharedDefault = (spec: Pick<NoticeSpec, 'enabled'> | undefined) => spec?.enabled ?? true
/** Whether a kind goes to an account's own recipients when the account has not listed its kinds. */
export const accountDefault = (spec: Pick<NoticeSpec, 'enabled' | 'account' | 'freeform'> | undefined) => spec?.freeform ? false : spec?.account ?? spec?.enabled ?? true

export type RouteNotice = { kind: string; level: NoticeLevel; context?: NoticeContext }
export type RouteState = {
  /** The declaration of the notice's kind. */
  catalog: NoticeSpec | undefined
  rules: NotificationRules
  script?: Pick<Script, 'notify'>
  account?: Pick<Account, 'notify'>
  /** Registered channels; `recipient` is true when the channel declares one, `shared` is false when it takes no shared notices. */
  channels: readonly { id: string; recipient: boolean; shared?: boolean }[]
}
export type Routes = {
  /** Shared channels the notice goes to. */
  shared: string[]
  /** Channels that send it once more to the account's own recipient. */
  account: string[]
}

/** Where one notice goes (§2.6 steps 0 to 3). Workflow sends (step 4) do not pass through here. */
export function routeNotice(notice: RouteNotice, state: RouteState): Routes {
  const { kind, level, context } = notice
  // 0. A freeform kind switched off in the rules goes nowhere, whatever the 托管 or the account chose.
  if (state.catalog?.freeform && state.rules.kinds[kind] === false) return { shared: [], account: [] }
  const forced = state.script?.notify?.kinds?.[kind]
  // 1. The 托管 muted the kind: inbox only, on every route.
  if (forced === false) return { shared: [], account: [] }
  const shared: string[] = []
  // 2. Shared channels.
  if (forced === true || (state.rules.kinds[kind] ?? sharedDefault(state.catalog))) {
    for (const channel of state.channels) {
      if (channel.shared === false) continue
      const route = channelRoute(state.rules, channel.id)
      const override = route.overrides[kind]
      if (!route.enabled || override === 'never') continue
      if (override !== 'always' && levelRank(level) < levelRank(route.minLevel)) continue
      if (route.queueDigest && kind === 'host:run.finished' && context?.queueId) continue
      shared.push(channel.id)
    }
  }
  // 3. The account's own recipients, regardless of the shared channels' settings.
  const account: string[] = []
  const notify = state.account?.notify
  if (context?.accountId && notify?.enabled && (notify.kinds ? notify.kinds.includes(kind) : accountDefault(state.catalog))) {
    for (const [channel, recipient] of Object.entries(notify.to ?? {})) {
      if (!recipient || !state.channels.some(item => item.id === channel && item.recipient)) continue
      account.push(channel)
    }
  }
  return { shared, account }
}

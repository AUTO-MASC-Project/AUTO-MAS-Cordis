import { createHash, randomBytes } from 'node:crypto'
import type { OperationEffect, OperationKind } from './operations.ts'

const lifetime = 5 * 60_000
const perToken = 20

/** What a program has to put to the user before the operation runs. */
export type Confirmation = {
  operation: string
  name: string
  effect: OperationEffect
  /** What follows from it, from the description of the operation. */
  description?: string
  /** What it works on. */
  targets: { label: string; value: string }[]
  code: string
  expiresAt: string
}

/**
 * Thrown by `invoke` instead of running a destructive or host operation for an access token. Calling again with the code
 * runs it. This keeps programs from doing such things by mistake; it does not keep them from confirming on their own.
 */
export class ConfirmationRequired extends Error {
  readonly confirmation: Confirmation
  constructor(confirmation: Confirmation) {
    super(`「${confirmation.name}」需要确认。请先向用户说明后果，得到同意后带上确认码再次调用`)
    this.name = 'ConfirmationRequired'
    this.confirmation = confirmation
  }
}

/** By name, as the registry may come from another bundle than its caller. */
export function confirmationOf(error: unknown): Confirmation | undefined {
  return error instanceof Error && error.name === 'ConfirmationRequired' ? (error as ConfirmationRequired).confirmation : undefined
}

/** The same text for the same input, whatever the order of its keys. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.entries(value).filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a < b ? -1 : 1).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(',')}}`
  return JSON.stringify(value) ?? 'null'
}

/** Codes that are handed out: each runs one call, for the same token, operation and input, within five minutes. */
export class Confirmations {
  private readonly pending = new Map<string, { token: string; call: string; expires: number }>()
  private readonly now: () => number

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  private callOf(kind: OperationKind, id: string, input: unknown) {
    return createHash('sha256').update(canonical([kind, id, input])).digest('base64url')
  }

  issue(token: string, kind: OperationKind, id: string, input: unknown) {
    const now = this.now()
    for (const [code, entry] of this.pending) if (entry.expires <= now) this.pending.delete(code)
    const own = [...this.pending].filter(([, entry]) => entry.token === token)
    for (const [code] of own.slice(0, Math.max(0, own.length - perToken + 1))) this.pending.delete(code)
    const code = randomBytes(12).toString('base64url')
    const expires = now + lifetime
    this.pending.set(code, { token, call: this.callOf(kind, id, input), expires })
    return { code, expiresAt: new Date(expires).toISOString() }
  }

  /** Uses up the code. False when it is unknown, expired or was given for something else. */
  redeem(code: string, token: string, kind: OperationKind, id: string, input: unknown) {
    const entry = this.pending.get(code)
    if (!entry || entry.token !== token) return false
    this.pending.delete(code)
    return entry.expires > this.now() && entry.call === this.callOf(kind, id, input)
  }
}

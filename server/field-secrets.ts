import { CredentialVault, type EncryptedCredential } from './community/vault.ts'
import type { Field, Input } from './ui.ts'

/**
 * Credentials (docs/contracts/credentials.md): `kind: 'password'` fields of scripts and accounts are sealed by the host
 * when saved and only revealed for a run. Each value is bound to its owner and key, so a sealed value copied to
 * another account or field cannot be revealed there.
 */

export type SealedField = { $sealed: EncryptedCredential }
export type SecretOwner = { kind: 'script' | 'account'; id: string }

/** Form input key listing password fields whose saved value should be dropped. */
export const clearSecretsKey = '$clearSecrets'

export function isSealed(value: unknown): value is SealedField {
  const sealed = (value as SealedField | undefined)?.$sealed
  return !!sealed && typeof sealed === 'object' && sealed.version === 1
    && typeof sealed.nonce === 'string' && typeof sealed.cipher === 'string' && typeof sealed.tag === 'string'
}

export const isSecretField = (field: Field) => field.kind === 'password'

const context = (owner: SecretOwner, key: string) => `field-secret:${owner.kind}:${owner.id}:${key}`

export function clearedSecrets(input: Input): Set<string> {
  const value = input[clearSecretsKey]
  if (value === undefined) return new Set()
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new Error('要清除的密码字段无效')
  return new Set(value as string[])
}

export class FieldSecrets {
  private readonly vault: CredentialVault

  constructor(dataDir: string) {
    this.vault = new CredentialVault(dataDir, 'plugin')
  }

  /**
   * Replaces password fields of `values` with sealed values. A blank field keeps the previous sealed value, a field
   * listed in `clear` is dropped. Other values pass through untouched.
   */
  async seal(fields: readonly Field[], values: Input, previous: Input | undefined, owner: SecretOwner, clear: ReadonlySet<string> = new Set()): Promise<Input> {
    const output: Input = { ...values }
    for (const field of fields.filter(isSecretField)) {
      const raw = output[field.key]
      const old = previous?.[field.key]
      if (clear.has(field.key)) delete output[field.key]
      else if (isSealed(raw)) {
        // Only a value this owner already holds may come back sealed (e.g. a prepare hook passing it through).
        if (!isSealed(old) || JSON.stringify(old) !== JSON.stringify(raw)) throw new Error(`${field.label}无效`)
      } else if (typeof raw === 'string' && raw !== '') {
        if (raw.length > 4096 || /[\u0000]/u.test(raw)) throw new Error(`${field.label}过长或包含无效字符`)
        output[field.key] = { $sealed: await this.vault.seal(context(owner, field.key), raw) } satisfies SealedField
      } else if (isSealed(old)) output[field.key] = old
      else delete output[field.key]
    }
    return output
  }

  async reveal(value: unknown, owner: SecretOwner, key: string): Promise<string | undefined> {
    if (!isSealed(value)) return undefined
    return this.vault.reveal(context(owner, key), value.$sealed)
  }

  /** Re-seals every sealed value in `values` for another owner, as when a script or account is copied. */
  async rebind(values: Input, from: SecretOwner, to: SecretOwner): Promise<Input> {
    const output: Input = { ...values }
    for (const [key, value] of Object.entries(values)) {
      if (!isSealed(value)) continue
      const raw = await this.reveal(value, from, key).catch(() => undefined)
      if (raw === undefined) delete output[key]
      else output[key] = { $sealed: await this.vault.seal(context(to, key), raw) } satisfies SealedField
    }
    return output
  }

  /** Seals one value outside a form, for host fields such as an account's Server 酱 SendKey. */
  async sealValue(raw: string, owner: SecretOwner, key: string): Promise<SealedField> {
    return { $sealed: await this.vault.seal(context(owner, key), raw) }
  }
}

/** Run-time access to the script's and account's sealed fields. Revealed values are masked in the run's output. */
export interface RunCredentials {
  /** Whether a saved value exists. Looks at the account first, then the hosting script. */
  has(key: string): boolean
  /** Reveals a saved value, or `undefined` when none is saved. From then on the value is masked in logs, actions, notices and results. */
  reveal(key: string): Promise<string | undefined>
  /** Masks a value the adapter obtained elsewhere (e.g. a token derived from a credential). */
  mask(value: string): void
}

/** Replaces revealed values in text. Values shorter than 4 characters are not masked, so logs stay readable. */
export class Redactor {
  private readonly values = new Set<string>()

  add(value: string) {
    if (value.length >= 4) this.values.add(value)
  }

  text(line: string) {
    let output = line
    for (const value of [...this.values].sort((a, b) => b.length - a.length)) output = output.split(value).join('******')
    return output
  }

  /** Masks strings anywhere inside a JSON-like value. */
  deep<T>(value: T): T {
    if (!this.values.size) return value
    if (typeof value === 'string') return this.text(value) as T
    if (Array.isArray(value)) return value.map(item => this.deep(item)) as T
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.deep(item)])) as T
    return value
  }
}

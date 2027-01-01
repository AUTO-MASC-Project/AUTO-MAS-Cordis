import { randomUUID } from 'node:crypto'
import { cp, lstat, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { applyEdits, modify, parse as parseJsonc, type ParseError } from 'jsonc-parser'
import { isScalar, parseDocument, stringify } from 'yaml'
import type { LogLevel } from './logging.ts'
import { CredentialVault, type EncryptedCredential } from './community/vault.ts'

/**
 * Configuration isolation (docs/contracts/isolation.md): every write a run makes into a script's own folder goes
 * through a session. The journal is sealed and saved before each change, the host undoes the session when the run
 * ends, and a journal left by a crash is undone the next time the adapter starts or runs.
 */

export type KeyPath = readonly (string | number)[]
export type ManagedFormat = 'json' | 'jsonc' | 'yaml'

/** A deviation from a contract that a script's own limits force on an adapter. Shown to users; tests allow only `scope`. */
export type ContractException = {
  kind: `${'isolation' | 'target' | 'notice' | 'credential' | 'option' | 'plan'}.${string}`
  /** What is done and what it affects, in words a user understands. */
  summary: string
  /** Why the contract cannot be followed, usually a limit of the downstream script. */
  reason: string
  /**
   * What the exception covers. For `isolation.persistent`: `<file name>#<key.path>` entries, for example
   * `app.json#auto_start`; the file name is compared case-insensitively.
   */
  scope?: string[]
}

export type RestoreReport = {
  restored: number
  /** Values the script itself changed during the run; they are left as the script wrote them. */
  kept: { file: string; path?: KeyPath }[]
  failed: { file: string; error: string }[]
}

export interface ManagedFiles {
  /** Sets leaves of a JSON, JSONC or YAML file. `create` makes a missing file; the parts it creates are removed again. */
  patch(file: string, leaves: [KeyPath, unknown][], options?: { format?: ManagedFormat; create?: boolean }): Promise<void>
  /** Replaces the first match in a text file. Restored only while the file still contains the replacement. */
  replace(file: string, pattern: RegExp, replacement: (matched: string) => string): Promise<void>
  /**
   * Puts the MASuzuran-owned `source` (file or folder) in place of `target`. When the session ends the latest `target`
   * is saved back to `source` (unless `saveBack: false`) and the original `target` returns.
   */
  swap(target: string, source: string, options?: { saveBack?: boolean }): Promise<void>
  /** Registers a file or folder the run is about to create; it is deleted when the session ends. */
  track(path: string): Promise<void>
  /** `track` followed by writing the file. */
  create(path: string, content: string | Uint8Array): Promise<void>
  /**
   * Writes leaves that stay after the run. Only allowed inside a declared `isolation.persistent` exception;
   * the first original value of each leaf is kept so the change can be reverted later.
   */
  persist(file: string, leaves: [KeyPath, unknown][], options?: { format?: ManagedFormat }): Promise<void>
  /** Undoes the session in reverse order. Safe to call again; the host calls it when the run ends. */
  restore(): Promise<RestoreReport>
}

/** Changes of an interrupted run that are not undone yet. `started` is missing when the journal cannot be read. */
export type PendingJournal = { adapter: string; id: string; started?: string; files: string[] }
export type IdleCheck = (files: string[]) => Promise<true | string>

type Leaf = { path: (string | number)[]; existed: boolean; original?: unknown; managed: unknown; added?: (string | number)[] }
type Operation =
  | { kind: 'patch'; file: string; format: ManagedFormat; created: boolean; leaves: Leaf[] }
  | { kind: 'replace'; file: string; before: string; after: string }
  | { kind: 'swap'; target: string; source: string; backup?: string; saveBack: boolean }
  | { kind: 'track'; path: string }
type Journal = { version: 1; adapter: string; id: string; started: string; operations: Operation[] }
/** One leaf changed for good, with its value before the first change. */
export type PersistentRecord = { file: string; format: ManagedFormat; path: (string | number)[]; existed: boolean; original?: unknown; at: string }

const BOM = '﻿'
/** Compares parsed values regardless of object key order, which tools are free to change when they re-save a file. */
const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical((value as Record<string, unknown>)[key])])) : value
const same = (a: unknown, b: unknown) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b))
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'

function formatOf(file: string, format?: ManagedFormat): ManagedFormat {
  if (format) return format
  if (/\.ya?ml$/iu.test(file)) return 'yaml'
  if (/\.jsonc$/iu.test(file)) return 'jsonc'
  return 'json'
}

function absolute(path: string) {
  if (typeof path !== 'string' || !path || !isAbsolute(path)) throw new Error(`托管文件需要绝对路径：${String(path)}`)
  return resolve(path)
}

async function readText(file: string) {
  return readFile(file, 'utf8').catch(error => { if (missing(error)) return undefined; throw error })
}

async function exists(path: string) {
  return lstat(path).then(() => true, error => { if (missing(error)) return false; throw error })
}

/** Writes through a sibling temporary file so a crash never leaves a half-written configuration. */
async function writeAtomic(file: string, content: string | Uint8Array) {
  await mkdir(dirname(file), { recursive: true })
  const temporary = `${file}.${randomUUID().slice(0, 8)}.masc-tmp`
  await writeFile(temporary, content)
  try { await rename(temporary, file) } catch (error) { await rm(temporary, { force: true }); throw error }
}

/** The value of a one-line scalar in the quoting of the scalar it replaces, or undefined when it does not fit on the line. */
function yamlScalar(value: unknown, type: unknown) {
  if (value !== null && typeof value === 'object') return undefined
  const style = type === 'QUOTE_DOUBLE' || type === 'QUOTE_SINGLE' || type === 'PLAIN' ? type : undefined
  const text = style && stringify(value, { defaultStringType: style, lineWidth: 0 }).replace(/\n$/u, '')
  return text && !text.includes('\n') ? text : undefined
}

/** Parsed value and an editor for one document; JSON keeps its layout, YAML keeps comments. */
function open(format: ManagedFormat, text: string) {
  if (format === 'yaml') {
    // Some tools (OneDragon) leave NUL padding behind after a crash; the tool itself ignores it, so it is dropped here too.
    const clean = text.replace(/\u0000+/gu, '')
    const crlf = clean.includes('\r\n')
    let current = clean.trim() ? clean : '{}'
    let document = parseDocument(current)
    if (document.errors.length) throw new Error(`YAML 无法读取：${document.errors[0]!.message}`)
    const rewrite = () => {
      const text = String(document)
      current = crlf ? text.replace(/\r?\n/gu, '\r\n') : text
      document = parseDocument(current)
    }
    return {
      value: () => document.toJS() as unknown,
      set(path: (string | number)[], value: unknown) {
        const node = value === undefined ? undefined : document.getIn(path, true)
        // Writing a whole document moves comments and line breaks, so a scalar is replaced within its line when that gives the same result.
        const written = isScalar(node) && node.range && !/[\r\n]/u.test(current.slice(node.range[0], node.range[1])) ? yamlScalar(value, node.type) : undefined
        const edited = written !== undefined ? current.slice(0, (node as { range: number[] }).range[0]) + written + current.slice((node as { range: number[] }).range[1]) : undefined
        if (value === undefined) document.deleteIn(path)
        else if (isScalar(node) && (value === null || typeof value !== 'object')) node.value = value
        else document.setIn(path, document.createNode(value))
        const checked = edited === undefined ? undefined : parseDocument(edited)
        if (edited === undefined || !checked || checked.errors.length || !same(checked.toJS(), document.toJS())) { rewrite(); return }
        current = edited
        document = checked
      },
      text: () => current,
    }
  }
  let current = text.trim() ? text : '{}'
  const errors: ParseError[] = []
  parseJsonc(current, errors, { allowTrailingComma: format === 'jsonc' })
  if (errors.length) throw new Error('JSON 无法读取')
  const indent = /^[ \t]*\{\s*\n([ \t]+)\S/u.exec(current)?.[1]
  const formattingOptions = indent?.startsWith('\t') ? { insertSpaces: false, tabSize: 1 } : { insertSpaces: true, tabSize: indent?.length || 2 }
  return {
    value: () => parseJsonc(current) as unknown,
    set(path: (string | number)[], value: unknown) {
      current = applyEdits(current, modify(current, path, value, { formattingOptions }))
    },
    text: () => current,
  }
}

function lookup(value: unknown, path: readonly (string | number)[]) {
  return path.reduce<unknown>((node, key) => node && typeof node === 'object' ? (node as Record<string | number, unknown>)[key] : undefined, value)
}

const emptyObject = (value: unknown) => !!value && typeof value === 'object' && !Array.isArray(value) && !Object.keys(value).length

const operationFile = (operation: Operation) => operation.kind === 'swap' ? operation.target : operation.kind === 'track' ? operation.path : operation.file

async function undo(operations: Operation[]): Promise<RestoreReport> {
  const report: RestoreReport = { restored: 0, kept: [], failed: [] }
  for (const operation of [...operations].reverse()) {
    const file = operationFile(operation)
    try {
      if (operation.kind === 'track') {
        await rm(operation.path, { recursive: true, force: true })
        report.restored++
      } else if (operation.kind === 'replace') {
        const text = await readText(operation.file)
        if (text === undefined || !text.includes(operation.after)) { report.kept.push({ file }); continue }
        await writeAtomic(operation.file, text.replace(operation.after, () => operation.before))
        report.restored++
      } else if (operation.kind === 'swap') {
        if (operation.saveBack && await exists(operation.target)) {
          const staged = `${operation.source}.${randomUUID().slice(0, 8)}.masc-tmp`
          await cp(operation.target, staged, { recursive: true })
          await rm(operation.source, { recursive: true, force: true })
          await rename(staged, operation.source)
        }
        await rm(operation.target, { recursive: true, force: true })
        if (operation.backup) await cp(operation.backup, operation.target, { recursive: true })
        if (operation.backup) await rm(operation.backup, { recursive: true, force: true })
        report.restored++
      } else {
        const raw = await readText(operation.file)
        if (raw === undefined) continue
        const bom = raw.startsWith(BOM) ? BOM : ''
        const document = open(operation.format, raw.slice(bom.length))
        let changed = false
        for (const leaf of [...operation.leaves].reverse()) {
          if (!same(lookup(document.value(), leaf.path), leaf.managed)) { report.kept.push({ file, path: leaf.path }); continue }
          document.set(leaf.path, leaf.existed ? leaf.original : undefined)
          if (leaf.added && leaf.added.length < leaf.path.length && emptyObject(lookup(document.value(), leaf.added))) document.set(leaf.added, undefined)
          changed = true
          report.restored++
        }
        if (operation.created && emptyObject(document.value())) await rm(operation.file, { force: true })
        else if (changed) await writeAtomic(operation.file, bom + document.text())
      }
    } catch (error) {
      report.failed.push({ file, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return report
}

function scopeAllows(exceptions: readonly ContractException[], file: string, path: KeyPath) {
  const entry = `${basename(file).toLowerCase()}#${path.join('.')}`
  return exceptions.some(exception => exception.kind === 'isolation.persistent'
    && exception.scope?.some(scope => {
      const [name, key = ''] = scope.split('#')
      return `${name!.toLowerCase()}#${key}` === entry
    }))
}

export class ManagedFilesService {
  private readonly root: string
  private readonly vault: CredentialVault
  private readonly active = new Set<string>()
  private readonly queues = new Map<string, Promise<unknown>>()

  constructor(dataDir: string) {
    this.root = join(resolve(dataDir), 'managed-files')
    this.vault = new CredentialVault(dataDir, 'plugin')
  }

  private directory(adapter: string) {
    if (!/^[a-z0-9][a-z0-9._-]*$/u.test(adapter)) throw new Error(`专项 ID 无效：${adapter}`)
    return join(this.root, adapter)
  }

  /** Runs `task` after every earlier task of the same adapter, so recovery never races a session being opened. */
  private serial<T>(adapter: string, task: () => Promise<T>) {
    const previous = this.queues.get(adapter) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(task)
    this.queues.set(adapter, next)
    return next
  }

  private async seal(path: string, context: string, value: unknown) {
    await writeAtomic(path, JSON.stringify(await this.vault.seal(context, JSON.stringify(value))))
  }

  private async unseal<T>(path: string, context: string): Promise<T | undefined> {
    const raw = await readText(path)
    if (raw === undefined) return undefined
    return JSON.parse(await this.vault.reveal(context, JSON.parse(raw) as EncryptedCredential)) as T
  }

  /**
   * Undoes journals an earlier run of `adapter` left behind. Journals of sessions still open in this process are skipped.
   * Returns why journals remain; a run must not start while any remain, or it would record managed values as originals.
   */
  recover(adapter: string, idle?: IdleCheck, log: (line: string, level: Extract<LogLevel, 'info' | 'error'>) => void = () => {}) {
    return this.serial(adapter, async () => {
      const directory = this.directory(adapter)
      const remaining: string[] = []
      const names = await readdir(directory).catch(error => { if (missing(error)) return [] as string[]; throw error })
      for (const name of names.filter(name => name.endsWith('.journal'))) {
        const id = name.slice(0, -'.journal'.length)
        if (this.active.has(`${adapter}:${id}`)) continue
        try {
          const journal = await this.unseal<Journal>(join(directory, name), `managed-files:${adapter}:${id}`)
          if (!journal) continue
          const files = journal.operations.map(operationFile)
          const ready = idle ? await idle(files) : true
          if (ready !== true) { remaining.push(ready); continue }
          const report = await undo(journal.operations)
          if (report.failed.length) {
            const reason = report.failed.map(item => `${item.file}（${item.error}）`).join('；')
            log(`还原上次中断运行改动的配置失败：${reason}`, 'error')
            remaining.push(reason)
            continue
          }
          await rm(join(directory, name), { force: true })
          await rm(join(directory, id), { recursive: true, force: true })
          log(`已还原上次中断运行改动的配置（${report.restored} 项）`, 'info')
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          log(`还原上次中断运行改动的配置失败：${reason}`, 'error')
          remaining.push(reason)
        }
      }
      // Backups of sessions that crashed before their journal named them.
      for (const name of names) {
        if (name.endsWith('.journal') || name === 'persistent.json' || this.active.has(`${adapter}:${name}`)) continue
        if (!names.includes(`${name}.journal`)) await rm(join(directory, name), { recursive: true, force: true })
      }
      return remaining
    })
  }

  /** Journals no open session owns, of every adapter including uninstalled ones. Runs of the adapter are refused while one remains. */
  async pending(): Promise<PendingJournal[]> {
    const adapters = await readdir(this.root, { withFileTypes: true }).catch(error => { if (missing(error)) return []; throw error })
    const pending: PendingJournal[] = []
    for (const { name: adapter } of adapters.filter(entry => entry.isDirectory())) {
      for (const name of await readdir(join(this.root, adapter))) {
        if (!name.endsWith('.journal')) continue
        const id = name.slice(0, -'.journal'.length)
        if (this.active.has(`${adapter}:${id}`)) continue
        // A journal that can no longer be read is listed too: it blocks runs just the same.
        const journal = await this.unseal<Journal>(join(this.root, adapter, name), `managed-files:${adapter}:${id}`).catch(() => undefined)
        pending.push({ adapter, id, started: journal?.started, files: [...new Set(journal?.operations.map(operationFile))] })
      }
    }
    return pending
  }

  /** Forgets a journal and the originals it holds, leaving the script's files as they are now. Only on the user's request. */
  discard(adapter: string, id: string) {
    return this.serial(adapter, async () => {
      const directory = this.directory(adapter)
      if (!/^[0-9a-f-]{36}$/u.test(id)) throw new Error('记录 ID 无效')
      if (this.active.has(`${adapter}:${id}`)) throw new Error('这次运行还没有结束，不能放弃还原')
      if (!await exists(join(directory, `${id}.journal`))) throw new Error('配置已经还原或放弃')
      await rm(join(directory, `${id}.journal`))
      await rm(join(directory, id), { recursive: true, force: true })
    })
  }

  /** Opens a session for one run of `adapter`. */
  async open(adapter: string, exceptions: readonly ContractException[] = []): Promise<ManagedFiles> {
    const directory = this.directory(adapter)
    const id = randomUUID()
    const key = `${adapter}:${id}`
    const journal: Journal = { version: 1, adapter, id, started: new Date().toISOString(), operations: [] }
    const journalPath = join(directory, `${id}.journal`)
    const save = () => this.seal(journalPath, `managed-files:${key}`, journal)
    const persistentPath = join(directory, 'persistent.json')
    const persistentContext = `managed-files:${adapter}:persistent`
    let closed = false
    let finished: Promise<RestoreReport> | undefined
    let swaps = 0
    this.active.add(key)
    const live = () => { if (closed) throw new Error('本次运行的托管文件会话已结束') }
    const run = <T>(task: () => Promise<T>) => this.serial(adapter, async () => { live(); return task() })

    const edit = async (file: string, leaves: [KeyPath, unknown][], format: ManagedFormat, create: boolean, record: (path: (string | number)[], before: unknown, existed: boolean, added?: (string | number)[]) => void) => {
      const raw = await readText(file)
      if (!leaves.length || raw === undefined && !create) return false
      const bom = raw?.startsWith(BOM) ? BOM : ''
      const document = open(format, raw === undefined ? '' : raw.slice(bom.length))
      for (const [keys, value] of leaves) {
        const path = [...keys]
        const before = lookup(document.value(), path)
        const depth = path.findIndex((_, index) => lookup(document.value(), path.slice(0, index + 1)) === undefined)
        record(path, before, before !== undefined, depth >= 0 ? path.slice(0, depth + 1) : undefined)
        document.set(path, value)
      }
      return { write: () => writeAtomic(file, bom + document.text()) }
    }

    const session: ManagedFiles = {
      patch: (input, leaves, options) => run(async () => {
        const file = absolute(input)
        const format = formatOf(file, options?.format)
        const created = !(await exists(file))
        let operation = journal.operations.find((item): item is Extract<Operation, { kind: 'patch' }> => item.kind === 'patch' && item.file === file)
        // A leaf patched again keeps the original from its first patch; only the managed value moves on.
        const added: Leaf[] = []
        const known = (path: (string | number)[]) => operation?.leaves.some(leaf => same(leaf.path, path)) || added.some(leaf => same(leaf.path, path))
        const result = await edit(file, leaves, format, options?.create ?? false, (path, original, existed, parent) => {
          if (!known(path)) added.push({ path, existed, original, managed: undefined, ...parent ? { added: parent } : {} })
        })
        if (!result) return
        if (!operation) {
          operation = { kind: 'patch', file, format, created, leaves: [] }
          journal.operations.push(operation)
        }
        operation.leaves.push(...added)
        for (const [keys, value] of leaves) operation.leaves.find(leaf => same(leaf.path, [...keys]))!.managed = value
        await save()
        await result.write()
      }),
      replace: (input, pattern, replacement) => run(async () => {
        const file = absolute(input)
        const text = await readText(file)
        if (text === undefined) throw new Error(`找不到要修改的文件：${file}`)
        const match = new RegExp(pattern.source, pattern.flags.replace('g', '')).exec(text)
        if (!match) return
        const after = replacement(match[0])
        if (after === match[0]) return
        journal.operations.push({ kind: 'replace', file, before: match[0], after })
        await save()
        await writeAtomic(file, text.slice(0, match.index) + after + text.slice(match.index + match[0].length))
      }),
      swap: (inputTarget, inputSource, options) => run(async () => {
        const target = absolute(inputTarget)
        const source = absolute(inputSource)
        if (journal.operations.some(item => item.kind === 'swap' && item.target === target)) throw new Error(`同一位置只能交换一次：${target}`)
        let backup: string | undefined
        if (await exists(target)) {
          backup = join(directory, id, `swap-${++swaps}`)
          await mkdir(dirname(backup), { recursive: true })
          await cp(target, `${backup}.tmp`, { recursive: true })
          await rename(`${backup}.tmp`, backup)
        }
        journal.operations.push({ kind: 'swap', target, source, ...backup ? { backup } : {}, saveBack: options?.saveBack ?? true })
        await save()
        await rm(target, { recursive: true, force: true })
        if (await exists(source)) await cp(source, target, { recursive: true })
      }),
      track: input => run(async () => {
        const path = absolute(input)
        if (journal.operations.some(item => item.kind === 'track' && item.path === path)) return
        journal.operations.push({ kind: 'track', path })
        await save()
      }),
      async create(input, content) {
        await session.track(input)
        await run(() => writeAtomic(absolute(input), content))
      },
      persist: (input, leaves, options) => run(async () => {
        const file = absolute(input)
        for (const [keys] of leaves) if (!scopeAllows(exceptions, file, keys)) {
          throw new Error(`未声明的永久改动：${basename(file)}#${keys.join('.')}，请在专项的 isolation.persistent 例外中声明`)
        }
        const format = formatOf(file, options?.format)
        const records = await this.unseal<PersistentRecord[]>(persistentPath, persistentContext) ?? []
        const at = new Date().toISOString()
        const result = await edit(file, leaves, format, false, (path, original, existed) => {
          if (!records.some(item => item.file === file && same(item.path, path))) records.push({ file, format, path, existed, original, at })
        })
        if (!result) throw new Error(`找不到要修改的文件：${file}`)
        await this.seal(persistentPath, persistentContext, records)
        await result.write()
      }),
      restore: () => {
        finished ??= this.serial(adapter, async () => {
          closed = true
          const report = await undo(journal.operations)
          if (!report.failed.length) {
            await rm(journalPath, { force: true })
            await rm(join(directory, id), { recursive: true, force: true })
          }
          // A failed journal stays on disk for the next recovery, which must not skip it as an open session.
          this.active.delete(key)
          return report
        })
        return finished
      },
    }
    // Make sure the folder exists before the first save, so a crash between mkdir and save leaves nothing behind.
    await mkdir(directory, { recursive: true })
    return session
  }

  /** Permanent changes made under an `isolation.persistent` exception, with the value before the first change. */
  async persistent(adapter: string) {
    return await this.unseal<PersistentRecord[]>(join(this.directory(adapter), 'persistent.json'), `managed-files:${adapter}:persistent`) ?? []
  }

  /**
   * Puts back the values from before the first permanent change, in one `file` or in all. Leaves the script may have changed
   * since are overwritten. Refused while the adapter runs or its script has the files open.
   */
  revertPersistent(adapter: string, file?: string, idle?: IdleCheck) {
    return this.serial(adapter, async () => {
      if ([...this.active].some(key => key.startsWith(`${adapter}:`))) throw new Error('该专项正在运行，请在运行结束后撤销')
      const path = join(this.directory(adapter), 'persistent.json')
      const records = await this.unseal<PersistentRecord[]>(path, `managed-files:${adapter}:persistent`) ?? []
      const chosen = records.filter(item => file === undefined || item.file === file)
      if (!chosen.length) throw new Error('没有可撤销的永久改动')
      const ready = idle ? await idle([...new Set(chosen.map(item => item.file))]) : true
      if (ready !== true) throw new Error(ready)
      const failed: string[] = []
      const left = new Set(records.filter(item => !chosen.includes(item)))
      for (const [file, items] of Map.groupBy(chosen, item => item.file)) {
        try {
          const raw = await readText(file)
          // The program is gone, and with it the change.
          if (raw === undefined) continue
          const bom = raw.startsWith(BOM) ? BOM : ''
          const document = open(items[0]!.format, raw.slice(bom.length))
          for (const item of items) document.set(item.path, item.existed ? item.original : undefined)
          await writeAtomic(file, bom + document.text())
        } catch (error) {
          items.forEach(item => left.add(item))
          failed.push(`${file}（${error instanceof Error ? error.message : String(error)}）`)
        }
      }
      if (left.size) await this.seal(path, `managed-files:${adapter}:persistent`, records.filter(item => left.has(item)))
      else await rm(path, { force: true })
      if (failed.length) throw new Error(`撤销永久改动失败：${failed.join('；')}`)
    })
  }
}

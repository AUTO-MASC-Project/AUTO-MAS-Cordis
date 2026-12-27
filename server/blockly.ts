import { randomUUID } from 'node:crypto'
import { blocklyCompilerRevision, compileBlocklyWorkspace, copyBlocklyWorkspace, runBlocklyProgram, validateBlocklyProgram, type BlocklyProgram } from './blockly-compiler.ts'
import type { DatabaseTransaction, MasDatabase } from './database.ts'
import type { Row } from './storage.ts'
import type { Input } from './ui.ts'

export const blocklyDraftCollection = 'blockly-drafts'
export const publishedNodeCollection = 'published-nodes'
export const blocklyCollections = [blocklyDraftCollection, publishedNodeCollection] as const

/** A named field of a node's input or output object. Workflows offer these as sockets and as a field list. */
export type PublishedNodePort = { key: string; type: 'number' | 'string' | 'boolean' | 'json'; label: string }
type Ports = { inputs?: PublishedNodePort[]; outputs?: PublishedNodePort[] }
type Draft = Row & Ports & { name: string; workspace: Input; revision: number }
type Published = Row & Ports & { nodeId: string; name: string; version: number; draftRevision: number; compilerRevision: number; program: BlocklyProgram }
export type PublishedNodeSummary = { id: string; name: string; versions: number[]; ports: Record<number, Required<Ports>> }

declare module './database.ts' {
  interface MasTables {
    'blockly-drafts': Draft
    'published-nodes': Published
  }
}

function readPorts(value: unknown, label: string): PublishedNodePort[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > 24) throw new Error(`${label}最多 24 个`)
  const keys = new Set<string>()
  return value.map(item => {
    const port = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>
    const key = typeof port.key === 'string' ? port.key.trim() : ''
    if (!/^[A-Za-z_][\w-]{0,63}$/u.test(key) || ['__proto__', 'prototype', 'constructor'].includes(key)) throw new Error(`${label}的键名无效：${key || '（空）'}`)
    if (keys.has(key)) throw new Error(`${label}的键名重复：${key}`)
    keys.add(key)
    const type = port.type === 'number' || port.type === 'string' || port.type === 'boolean' ? port.type : 'json'
    const text = typeof port.label === 'string' && port.label.trim() ? port.label.trim().slice(0, 64) : key
    return { key, type, label: text }
  })
}

const portsOf = (row: Ports): Required<Ports> => ({ inputs: readPorts(row.inputs, '输入字段'), outputs: readPorts(row.outputs, '输出字段') })
export type PublishedNodes = ReturnType<typeof createPublishedNodes>

function isNodeId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(value)
}

function isVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isName(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= 100 && !/[\x00-\x1f\x7f]/u.test(value)
}

const recordId = (id: string, version: number) => `${id}@${version}`

function isPublished(row: Published | undefined): row is Published {
  return !!row && isNodeId(row.nodeId) && isVersion(row.version) && row.id === recordId(row.nodeId, row.version)
    && isName(row.name) && isVersion(row.draftRevision) && row.compilerRevision === blocklyCompilerRevision
}

async function versions(source: Pick<DatabaseTransaction, 'list'>, id?: string) {
  const rows = await source.list(publishedNodeCollection, id === undefined ? undefined : { where: { nodeId: id } })
  return rows.filter(row => isPublished(row) && (id === undefined || row.nodeId === id)).sort((left, right) => left.version - right.version)
}

const maxOutputBytes = 64 * 1024
const maxLogLines = 200

/** Runs a node program the way a workflow does, for the workspace's trial run. What the node itself reports comes back as `error`. */
function trial(program: BlocklyProgram, input: unknown) {
  const logs: string[] = []
  try {
    const output = runBlocklyProgram(program, input, line => { if (logs.push(line) > maxLogLines) logs.shift() })
    if (output !== undefined && Buffer.byteLength(JSON.stringify(output)) > maxOutputBytes) throw new Error('节点结果必须是 64 KiB 以内的 JSON')
    return { program, output: output ?? null, logs }
  } catch (error) { return { program, output: null, logs, error: error instanceof Error ? error.message : String(error) } }
}

function trialInput(value: unknown): unknown {
  if (value === undefined) return {}
  let encoded: string | undefined
  try { encoded = JSON.stringify(value) } catch { /* reported below */ }
  if (encoded === undefined || Buffer.byteLength(encoded) > maxOutputBytes) throw new Error('试运行的输入必须是 64 KiB 以内的 JSON')
  return JSON.parse(encoded)
}

export function createPublishedNodes(database: MasDatabase) {
  return {
    async list(): Promise<PublishedNodeSummary[]> {
      const groups = new Map<string, PublishedNodeSummary>()
      for (const row of await versions(database)) {
        const group = groups.get(row.nodeId) ?? { id: row.nodeId, name: row.name, versions: [], ports: {} }
        group.name = row.name
        group.versions.push(row.version)
        try { group.ports[row.version] = portsOf(row) } catch { group.ports[row.version] = { inputs: [], outputs: [] } }
        groups.set(row.nodeId, group)
      }
      return [...groups.values()]
    },
    /** The program of one published version, checked again on the way out of storage. The workflow engine interprets it. */
    async program(id: string, version: number): Promise<{ program: BlocklyProgram; name: string }> {
      if (!isNodeId(id) || !isVersion(version)) throw new Error('发布节点或版本无效')
      const row = await database.get(publishedNodeCollection, recordId(id, version))
      if (!isPublished(row)) throw new Error('发布节点不存在或编译版本不受支持')
      return { program: validateBlocklyProgram(row.program), name: row.name }
    },
  }
}

export function createBlocklyProjects(database: MasDatabase) {
  type Reader = Pick<DatabaseTransaction, 'get' | 'list'>
  async function getDraft(source: Reader, id: unknown): Promise<Draft> {
    if (!isNodeId(id)) throw new Error('Blockly 草稿 ID 无效')
    const draft = await source.get(blocklyDraftCollection, id)
    if (!draft || !isName(draft.name) || !isVersion(draft.revision)) throw new Error('Blockly 草稿不存在或内容无效')
    return draft
  }
  async function summary(source: Reader, draft: Draft) {
    return { id: draft.id, name: draft.name, revision: draft.revision, versions: (await versions(source, draft.id)).map(row => row.version) }
  }
  async function describe(source: Reader, draft: Draft) {
    return { ...await summary(source, draft), ...portsOf(draft), workspace: copyBlocklyWorkspace(draft.workspace) }
  }

  return {
    async list() {
      const drafts = (await database.list(blocklyDraftCollection)).filter(draft => isNodeId(draft.id) && isName(draft.name) && isVersion(draft.revision))
      const published = await versions(database)
      return drafts.map(draft => ({ id: draft.id, name: draft.name, revision: draft.revision,
        versions: published.filter(row => row.nodeId === draft.id).map(row => row.version) }))
    },
    async get(id: unknown) { return describe(database, await getDraft(database, id)) },
    preview(workspace: unknown, input?: unknown) { return trial(validateBlocklyProgram(compileBlocklyWorkspace(workspace)), trialInput(input)) },
    async save(input: Input) {
      const name = typeof input.name === 'string' ? input.name.trim() : ''
      if (!isName(name)) throw new Error('请输入有效的 Blockly 草稿名称')
      const workspace = copyBlocklyWorkspace(input.workspace)
      const ports = portsOf(input as Ports)
      return database.transaction(async tx => {
        const previous = input.id === undefined ? undefined : await getDraft(tx, input.id)
        if (previous && input.revision !== previous.revision) throw new Error('草稿已修改，请重新加载当前版本')
        const row = await tx.put(blocklyDraftCollection, { id: previous?.id ?? randomUUID(), name, workspace, ...ports, revision: (previous?.revision ?? 0) + 1 })
        return describe(tx, row)
      })
    },
    async publish(input: Input) {
      return database.transaction(async tx => {
        const draft = await getDraft(tx, input.id)
        if (input.revision !== draft.revision) throw new Error('草稿已修改，请先保存并确认当前版本')
        const program = validateBlocklyProgram(compileBlocklyWorkspace(draft.workspace))
        const encoded = JSON.stringify(program)
        const previous = await versions(tx, draft.id)
        const ports = portsOf(draft)
        const existing = previous.find(row => row.draftRevision === draft.revision && JSON.stringify(row.program) === encoded)
        if (existing) return { id: draft.id, name: existing.name, version: existing.version }
        const version = (previous.at(-1)?.version ?? 0) + 1
        const id = recordId(draft.id, version)
        if (await tx.get(publishedNodeCollection, id)) throw new Error('发布节点的版本记录冲突')
        await tx.put(publishedNodeCollection, { id, nodeId: draft.id, name: draft.name, version,
          draftRevision: draft.revision, compilerRevision: blocklyCompilerRevision, program, ...ports })
        return { id: draft.id, name: draft.name, version }
      })
    },
  }
}

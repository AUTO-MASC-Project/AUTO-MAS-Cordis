import { open, stat } from 'node:fs/promises'

/** Version resources larger than this are not read. */
const maximumResource = 1024 * 1024
const cache = new Map<string, { mtime: number; size: number; version?: string }>()

/**
 * Reads the version of a Windows executable or DLL from its version resource: `ProductVersion` from the string table
 * when present, otherwise the fixed file version. Undefined when the file has no version resource or is not PE.
 * Only the headers and the resource section are read; results are kept per path until the file changes.
 */
export async function fileVersion(path: string): Promise<string | undefined> {
  const info = await stat(path).catch(() => undefined)
  if (!info?.isFile()) return undefined
  const cached = cache.get(path)
  if (cached && cached.mtime === info.mtimeMs && cached.size === info.size) return cached.version
  const version = await readVersion(path).catch(() => undefined)
  cache.set(path, { mtime: info.mtimeMs, size: info.size, version })
  if (cache.size > 200) cache.delete(cache.keys().next().value!)
  return version
}

async function readVersion(path: string) {
  const handle = await open(path, 'r')
  try {
    const read = async (position: number, length: number) => {
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await handle.read(buffer, 0, length, position)
      return buffer.subarray(0, bytesRead)
    }
    const dos = await read(0, 64)
    if (dos.length < 64 || dos.readUInt16LE(0) !== 0x5a4d) return undefined
    const pe = dos.readUInt32LE(0x3c)
    const header = await read(pe, 24)
    if (header.length < 24 || header.readUInt32LE(0) !== 0x4550) return undefined
    const sections = header.readUInt16LE(6)
    const optionalSize = header.readUInt16LE(20)
    const optional = await read(pe + 24, optionalSize)
    const magic = optional.readUInt16LE(0)
    const directories = magic === 0x20b ? 112 : magic === 0x10b ? 96 : -1
    if (directories < 0 || optional.length < directories + 3 * 8) return undefined
    const resourceRva = optional.readUInt32LE(directories + 2 * 8)
    if (!resourceRva) return undefined
    const table = await read(pe + 24 + optionalSize, sections * 40)
    for (let index = 0; index < sections; index++) {
      const entry = table.subarray(index * 40, index * 40 + 40)
      if (entry.length < 40) break
      const virtualAddress = entry.readUInt32LE(12)
      const rawSize = entry.readUInt32LE(16)
      const rawPointer = entry.readUInt32LE(20)
      const virtualSize = Math.max(entry.readUInt32LE(8), rawSize)
      if (resourceRva < virtualAddress || resourceRva >= virtualAddress + virtualSize) continue
      const section = await read(rawPointer, Math.min(rawSize, 64 * 1024 * 1024))
      const located = versionResource(section, resourceRva - virtualAddress, virtualAddress)
      if (!located) return undefined
      const data = await read(rawPointer + located.offset, Math.min(located.size, maximumResource))
      return parseVersionInfo(data)
    }
    return undefined
  } finally {
    await handle.close()
  }
}

/** Finds the first RT_VERSION leaf in the resource directory; offsets are relative to the section's raw data. */
function versionResource(section: Buffer, root: number, sectionRva: number) {
  const entries = (offset: number) => {
    if (offset + 16 > section.length) return []
    const count = section.readUInt16LE(offset + 12) + section.readUInt16LE(offset + 14)
    const list: { id: number; target: number; directory: boolean }[] = []
    for (let index = 0; index < count && offset + 16 + index * 8 + 8 <= section.length; index++) {
      const at = offset + 16 + index * 8
      const target = section.readUInt32LE(at + 4)
      list.push({ id: section.readUInt32LE(at), target: target & 0x7fffffff, directory: (target & 0x80000000) !== 0 })
    }
    return list
  }
  const version = entries(root).find(entry => entry.id === 16 && entry.directory)
  if (!version) return undefined
  let node = version
  for (let depth = 0; depth < 2 && node.directory; depth++) {
    const next = entries(root + node.target)[0]
    if (!next) return undefined
    node = next
  }
  if (node.directory) return undefined
  const leaf = root + node.target
  if (leaf + 8 > section.length) return undefined
  const rva = section.readUInt32LE(leaf)
  const size = section.readUInt32LE(leaf + 4)
  const offset = rva - sectionRva
  return offset >= 0 ? { offset, size } : undefined
}

/** Parses VS_VERSIONINFO: ProductVersion from the first string table, else the fixed file version. */
export function parseVersionInfo(data: Buffer): string | undefined {
  const align = (value: number) => (value + 3) & ~3
  const block = (offset: number) => {
    if (offset + 6 > data.length) return undefined
    const length = data.readUInt16LE(offset)
    const valueLength = data.readUInt16LE(offset + 2)
    const type = data.readUInt16LE(offset + 4)
    let end = offset + 6
    while (end + 1 < data.length && data.readUInt16LE(end) !== 0) end += 2
    const key = data.subarray(offset + 6, end).toString('utf16le')
    const value = align(end + 2)
    return { length, valueLength, type, key, value, end: Math.min(offset + length, data.length) }
  }
  const root = block(0)
  if (!root || root.key !== 'VS_VERSION_INFO') return undefined
  let fixed: string | undefined
  if (root.valueLength >= 52 && data.readUInt32LE(root.value) === 0xfeef04bd) {
    const ms = data.readUInt32LE(root.value + 8)
    const ls = data.readUInt32LE(root.value + 12)
    fixed = [ms >>> 16, ms & 0xffff, ls >>> 16, ls & 0xffff].join('.')
  }
  let product: string | undefined
  for (let child = align(root.value + root.valueLength); child < root.end;) {
    const info = block(child)
    if (!info || !info.length) break
    if (info.key === 'StringFileInfo') {
      for (let table = info.value; table < info.end && !product;) {
        const strings = block(table)
        if (!strings || !strings.length) break
        for (let entry = strings.value; entry < strings.end;) {
          const item = block(entry)
          if (!item || !item.length) break
          if (item.key === 'ProductVersion' && item.valueLength) {
            const raw = data.subarray(item.value, Math.min(item.value + item.valueLength * 2, item.end)).toString('utf16le').replace(/\0+$/u, '').trim()
            if (raw) product = raw
          }
          entry = align(entry + item.length)
        }
        table = align(table + strings.length)
      }
    }
    child = align(child + info.length)
  }
  return product || fixed
}

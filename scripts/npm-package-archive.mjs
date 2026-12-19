import { createHash } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { Parser, create } from 'tar'

async function archiveFiles(archive) {
  const files = new Map()
  const parser = new Parser({
    onReadEntry: entry => {
      const chunks = []
      entry.on('data', chunk => chunks.push(chunk))
      entry.on('end', () => files.set(entry.path, Buffer.concat(chunks)))
    },
  })
  await new Promise((resolve, reject) => {
    parser.on('end', resolve)
    parser.on('error', reject)
    parser.end(archive)
  })
  return files
}

/**
 * Whether two package archives ship the same files. Manifest fields that only describe where the package
 * came from are ignored, so adding them does not count as a change to an already published version.
 */
export async function sameArchiveContents(left, right) {
  const [a, b] = await Promise.all([archiveFiles(left), archiveFiles(right)])
  if (a.size !== b.size) return false
  for (const [path, content] of a) {
    const other = b.get(path)
    if (!other) return false
    if (path === 'package/package.json') {
      const strip = body => {
        const { repository, gitHead, ...manifest } = JSON.parse(body.toString('utf8'))
        return JSON.stringify(manifest)
      }
      if (strip(content) !== strip(other)) return false
    } else if (!content.equals(other)) return false
  }
  return true
}

// Keep the same breadth-first order as tar on Linux. Windows may enumerate
// index.js before LICENSE, which changes the digest in the setup profile.
async function pluginEntries(directory) {
  const entries = ['package.json', 'dist']
  const folders = ['dist']
  for (const folder of folders) {
    const children = await readdir(join(directory, folder), { withFileTypes: true })
    children.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)))
    for (const child of children) {
      const path = folder + '/' + child.name
      entries.push(path)
      if (child.isDirectory()) folders.push(path)
    }
  }
  return entries
}

export async function npmPackageArchive(directory, entries) {
  const stream = create({
    cwd: directory, gzip: true, prefix: 'package', portable: true, mtime: new Date(0), noDirRecurse: !entries,
  }, entries ?? await pluginEntries(directory))
  const chunks = []
  const hash = createHash('sha512')
  for await (const chunk of stream) {
    chunks.push(chunk)
    hash.update(chunk)
  }
  const archive = Buffer.concat(chunks)
  return { archive, integrity: `sha512-${hash.digest('base64')}`, bytes: archive.length }
}

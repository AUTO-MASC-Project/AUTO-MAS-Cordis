import { execFileSync } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { Parser } from 'tar'
import { npmCli } from '../server/environment-install.ts'

export function npm(args, options) {
  return execFileSync(process.execPath, [npmCli(), ...args, '--workspaces=false'], {
    windowsHide: true, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, ...options,
  })
}

// Use the same file selection, permissions and tarball format as npm publish.
// Every local package has already been built by its own build command.
export async function npmPack(specs, destination) {
  await mkdir(destination, { recursive: true })
  const result = JSON.parse(npm(['pack', ...specs, '--ignore-scripts', '--json', '--pack-destination', destination]))
  if (result.length !== specs.length) throw new Error('npm pack did not return every requested archive')
  return result.map(({ name, version, filename: file, size: bytes, integrity }) => ({ name, version, file, bytes, integrity }))
}

async function archiveFiles(archive) {
  const files = new Map()
  const parser = new Parser({
    onReadEntry: entry => {
      if (entry.type === 'Directory') return entry.resume()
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

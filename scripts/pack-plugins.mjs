import { createHash } from 'node:crypto'
import { access, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { builtinSources } from '../server/builtin-sources.ts'
import { copyCandidates } from './external-plugin-archives.mjs'
import { npmPack, sameArchiveContents } from './npm-package-archive.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const output = join(root, 'release', 'npm')
const { values } = parseArgs({ options: { 'published-archives': { type: 'string' } } })
const publishedArchives = values['published-archives']
const packages = join(root, 'packages')
const directories = [
  ...[...Object.keys(builtinSources), 'hmr'].map(id => join(packages, 'plugins', id)),
  join(packages, 'plugin-sdk'), join(packages, 'runtime'),
]
for (const directory of directories) {
  await access(join(directory, 'dist'))
}
const previous = await readFile(join(output, 'index.json'), 'utf8').then(JSON.parse, error => {
  if (error.code === 'ENOENT') return []
  throw error
})
const manifest = await npmPack(directories, output)
if (publishedArchives) {
  // Preserve already published versions only when the actual files match.
  for (const entry of manifest) {
    const published = await readFile(join(publishedArchives, entry.file)).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!published) continue
    const integrity = 'sha512-' + createHash('sha512').update(published).digest('base64')
    if (integrity === entry.integrity) continue
    const file = join(output, entry.file)
    if (!await sameArchiveContents(await readFile(file), published)) {
      throw new Error('Changed published package needs a new version: ' + entry.name + '@' + entry.version)
    }
    await writeFile(file, published)
    Object.assign(entry, { integrity, bytes: published.length })
  }
}
manifest.push(...await copyCandidates(join(root, 'dist', 'release', 'external'), output))
// Do not leave optional archives from a previous joint build in a normal release.
const files = new Set(manifest.map(entry => entry.file))
for (const { file } of previous) {
  if (/^auto-mas-[a-z0-9._+-]+\.tgz$/iu.test(file) && !files.has(file)) await rm(join(output, file), { force: true })
}
await writeFile(join(output, 'index.json'), JSON.stringify(manifest, null, 2) + '\n')
console.log('Packed ' + manifest.length + ' npm release archives in ' + output)

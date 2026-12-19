import { execFileSync } from 'node:child_process'
import { mkdir, readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

// Publishes the archives this repository owns from release/npm. Packages from
// external repositories are published by their own workflows and are skipped.
// Versions already on npm are skipped, so the workflow can be rerun safely.
//
// --download <dir> instead fetches the already published archives of these
// packages, for `pack:plugins --published-archives <dir>`. Published versions
// stay byte-identical even when their manifests changed since.
const root = fileURLToPath(new URL('../', import.meta.url))
const { values } = parseArgs({ options: {
  'dry-run': { type: 'boolean' }, download: { type: 'string' }, 'known-plugins-only': { type: 'boolean' },
} })
const readJson = async path => JSON.parse(await readFile(path, 'utf8'))
const npm = (args, options) => execFileSync('npm', args, { shell: process.platform === 'win32', ...options })

const plugins = await readdir(join(root, 'packages', 'plugins'), { withFileTypes: true })
// First releases need a maintainer. An early plugin batch must never publish
// the Runtime while the external catalog is still being promoted.
const known = values['known-plugins-only']
  ? new Set((await readJson(join(root, 'scripts', 'published-plugin-integrity.json'))).map(entry => entry.name))
  : null
const output = known ? join(root, 'dist', 'local-plugin-archives') : join(root, 'release', 'npm')
const directories = plugins.filter(entry => entry.isDirectory()).map(entry => join(root, 'packages', 'plugins', entry.name)).sort()
if (!known) {
  directories.unshift(join(root, 'packages', 'plugin-sdk'))
  directories.push(join(root, 'packages', 'runtime'))
}
const packages = []
for (const directory of directories) {
  const manifest = await readJson(join(directory, 'package.json'))
  if (!manifest.private && (!known || known.has(manifest.name))) packages.push(manifest)
}

function published(name, version) {
  try {
    return npm(['view', `${name}@${version}`, 'version', '--json'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() !== ''
  } catch {
    return false
  }
}

if (values.download) {
  const destination = resolve(values.download)
  await mkdir(destination, { recursive: true })
  for (const { name, version } of packages) {
    if (!published(name, version)) continue
    npm(['pack', `${name}@${version}`, '--pack-destination', destination, '--silent'], { stdio: ['ignore', 'ignore', 'inherit'] })
    console.log(`downloaded ${name}@${version}`)
  }
} else {
  const archives = new Map((await readJson(join(output, 'index.json'))).map(entry => [entry.name, entry]))
  const failed = []
  for (const { name, version } of packages) {
    const archive = archives.get(name)
    if (!archive || archive.version !== version) throw new Error(`${output} is missing ${name}@${version}; rebuild release archives`)
    if (published(name, version)) {
      console.log(`skip ${name}@${version} (already published)`)
      continue
    }
    const tag = version.includes('-') ? 'next' : 'latest'
    console.log(`publish ${name}@${version} --tag ${tag}`)
    if (values['dry-run']) continue
    try {
      npm(['publish', join(output, archive.file), '--access', 'public', '--tag', tag], { stdio: 'inherit' })
    } catch (error) {
      if (!known) throw error
      failed.push(name + '@' + version)
    }
  }
  if (failed.length) throw new Error('Plugin releases failed: ' + failed.join(', '))
}

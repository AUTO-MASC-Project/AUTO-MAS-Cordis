import { createHash } from 'node:crypto'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { npm, npmPack } from './npm-package-archive.mjs'

// This repository publishes the SDK, local plugins and finally Runtime.
// Independent repositories have their own workflows.
const root = fileURLToPath(new URL('../', import.meta.url))
const { values } = parseArgs({ options: {
  'dry-run': { type: 'boolean' }, download: { type: 'string' }, 'known-plugins-only': { type: 'boolean' },
} })
const readJson = async path => JSON.parse(await readFile(path, 'utf8'))
const known = values['known-plugins-only']
const output = known ? join(root, 'dist', 'local-plugin-archives') : join(root, 'release', 'npm')
const plugins = await readdir(join(root, 'packages', 'plugins'), { withFileTypes: true })
const directories = plugins.filter(entry => entry.isDirectory()).map(entry => join(root, 'packages', 'plugins', entry.name)).sort()
const runtime = join(root, 'packages', 'runtime')
if (!known) {
  directories.unshift(join(root, 'packages', 'plugin-sdk'))
  directories.push(runtime)
}

function publishedVersions(name) {
  try {
    const versions = JSON.parse(npm(['view', name, 'versions', '--json'], { stdio: ['ignore', 'pipe', 'pipe'] }))
    return new Set(Array.isArray(versions) ? versions : [versions])
  } catch (error) {
    // Network and authentication errors must never be interpreted as a new package.
    if (error.stdout) {
      let result
      try { result = JSON.parse(error.stdout) } catch { throw error }
      if (result.error?.code === 'E404') return new Set()
    }
    throw error
  }
}

// Verify the published dependency tree from a clean project before publishing Runtime.
// Never include workspace links or locally staged candidate packages in this check.
async function verifyRuntime(archive) {
  const cwd = await mkdtemp(join(tmpdir(), 'masc-release-'))
  try {
    await writeFile(join(cwd, 'package.json'), '{"private":true}\n')
    npm(['install', archive, '--package-lock-only', '--strict-peer-deps', '--legacy-peer-deps=false',
      '--engine-strict', '--ignore-scripts', '--force=false', '--include=optional', '--no-fund', '--no-audit'], { cwd, stdio: 'inherit' })
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

const packages = []
for (const directory of directories) {
  const { name, version, private: internal } = await readJson(join(directory, 'package.json'))
  if (internal) continue
  const versions = publishedVersions(name)
  if (known && !versions.size) continue // First publication requires a maintainer.
  packages.push({ name, version, directory, exists: versions.has(version) })
}

if (values.download) {
  const specs = packages.filter(pkg => pkg.exists).map(pkg => pkg.name + '@' + pkg.version)
  if (specs.length) await npmPack(specs, resolve(values.download))
} else {
  const archives = new Map((await readJson(join(output, 'index.json'))).map(entry => [entry.name, entry]))
  const failed = []
  for (const { name, version, directory, exists } of packages) {
    const archive = archives.get(name)
    if (!archive || archive.version !== version) throw new Error(output + ' is missing ' + name + '@' + version)
    if (exists) {
      console.log('skip ' + name + '@' + version + ' (already published)')
      continue
    }
    const file = join(output, archive.file)
    const integrity = 'sha512-' + createHash('sha512').update(await readFile(file)).digest('base64')
    if (integrity !== archive.integrity) throw new Error('Archive changed since npm pack: ' + archive.file)
    const tag = version.includes('-') ? 'next' : 'latest'
    console.log('publish ' + name + '@' + version + ' --tag ' + tag)
    if (values['dry-run']) continue
    try {
      if (directory === runtime) await verifyRuntime(file)
      npm(['publish', file, '--access', 'public', '--tag', tag], { stdio: 'inherit' })
    } catch (error) {
      if (!known) throw error
      failed.push(name + '@' + version)
    }
  }
  if (failed.length) throw new Error('Plugin releases failed: ' + failed.join(', '))
}

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { officialPluginIds, externalPluginRepositories, defaultPluginIds } from '../server/builtin-sources.ts'
import { archiveFilename, readBuiltArchive } from './external-plugin-archives.mjs'
import { npmPackageArchive, sameArchiveContents } from './npm-package-archive.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const output = join(root, 'release', 'npm')
const { values } = parseArgs({ options: { 'published-archives': { type: 'string' } } })
const publishedArchives = values['published-archives']
const readJson = async path => JSON.parse(await readFile(path, 'utf8'))
const readManifest = path => readJson(join(path, 'package.json'))
const manifest = []
const mismatches = []
const runtimeRoot = join(root, 'packages', 'runtime')
const setupLock = new Map((await readJson(join(runtimeRoot, 'dist', 'setup-lock.json'))).map(plugin => [plugin.id, plugin]))

async function writeArchive(pkg, archive, integrity) {
  const file = archiveFilename(pkg)
  await writeFile(join(output, file), archive)
  manifest.push({ name: pkg.name, version: pkg.version, file, bytes: archive.length, integrity,
    ...(pkg.commit && { repository: pkg.repository, commit: pkg.commit }) })
}

async function pack(path, pkg, expected, entries) {
  const filename = archiveFilename(pkg)
  let { archive, integrity } = await npmPackageArchive(path, entries)
  if (expected && expected.name === pkg.name && expected.version === pkg.version && expected.integrity !== integrity && publishedArchives) {
    const published = await readFile(join(publishedArchives, filename)).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (published) {
      const digest = `sha512-${createHash('sha512').update(published).digest('base64')}`
      if (digest !== expected.integrity) throw new Error(`Published archive digest disagrees with the release lock: ${filename}`)
      // The published archive only stands in for a build that ships the same files. Changed code needs a new version.
      if (!await sameArchiveContents(archive, published)) {
        mismatches.push(`${pkg.name}@${pkg.version}`)
        return
      }
      archive = published
      integrity = digest
    }
  }
  if (expected && (expected.name !== pkg.name || expected.version !== pkg.version || expected.integrity !== integrity)) {
    mismatches.push(`${pkg.name}@${pkg.version}`)
    return
  }
  await writeArchive(pkg, archive, integrity)
}

await mkdir(output, { recursive: true })
const versions = new Map()
for (const id of officialPluginIds) {
  const expected = setupLock.get(id)
  if (!expected) throw new Error(`Setup lock is missing ${id}; rebuild the packages`)
  if (Object.hasOwn(externalPluginRepositories, id)) {
    await writeArchive(expected, await readBuiltArchive(expected), expected.integrity)
  } else {
    const path = join(root, 'packages', 'plugins', id)
    await pack(path, await readManifest(path), expected)
  }
  versions.set(expected.name, expected.version)
}
if (mismatches.length) throw new Error(`Archive contents differ from the release lock. Bump changed published versions and rebuild:\n${mismatches.join('\n')}`)

const runtime = await readManifest(runtimeRoot)
const sdkDirectory = join(root, 'packages', 'plugin-sdk')
const sdk = await readManifest(sdkDirectory)
await pack(sdkDirectory, sdk, undefined, ['package.json', 'dist', 'LICENSE'])
versions.set(sdk.name, sdk.version)
const descriptor = await readJson(join(runtimeRoot, 'dist', 'package.json'))
for (const id of officialPluginIds) {
  const release = setupLock.get(id)
  if (defaultPluginIds.has(id) || descriptor.compatibilityPlugins) runtime.dependencies[release.name] = release.version
}
for (const [name, version] of Object.entries(runtime.dependencies)) {
  if (!version.startsWith('workspace:')) continue
  if (!versions.has(name)) throw new Error(`Runtime references an unbuilt workspace: ${name}`)
  runtime.dependencies[name] = versions.get(name)
}
const tempRoot = await realpath(tmpdir())
const stage = await realpath(await mkdtemp(join(tempRoot, 'masc-npm-runtime-')))
if (dirname(stage) !== tempRoot) throw new Error(`Unexpected runtime staging directory: ${stage}`)
try {
  await writeFile(join(stage, 'package.json'), `${JSON.stringify(runtime, null, 2)}\n`)
  await cp(join(runtimeRoot, 'dist'), join(stage, 'dist'), { recursive: true })
  // The Runtime ships its dependency tree, so the launcher can install a release
  // without npm. Packages built here are not on npm yet and come from their archives.
  // Platform packages stay optional and are installed per machine.
  const local = manifest.filter(entry => runtime.dependencies[entry.name] === entry.version).map(entry => join(output, entry.file))
  execFileSync('npm', ['install', '--no-save', '--no-package-lock', '--omit=dev', '--omit=optional', '--omit=peer', '--legacy-peer-deps',
    '--ignore-scripts', '--no-bin-links', '--no-audit', '--no-fund', '--install-strategy=hoisted', ...local],
  { cwd: stage, stdio: 'inherit', shell: process.platform === 'win32' })
  await rm(join(stage, 'node_modules', '.package-lock.json'), { force: true })
  const bundled = { ...runtime, bundleDependencies: Object.keys(runtime.dependencies) }
  await writeFile(join(stage, 'package.json'), `${JSON.stringify(bundled, null, 2)}\n`)
  await pack(stage, bundled, undefined, ['package.json', 'dist', 'node_modules'])
} finally {
  await rm(stage, { recursive: true, force: true })
}
await writeFile(join(output, 'index.json'), `${JSON.stringify(manifest, null, 2)}\n`)
console.log(`Packed ${manifest.length} npm release archives in ${output}`)

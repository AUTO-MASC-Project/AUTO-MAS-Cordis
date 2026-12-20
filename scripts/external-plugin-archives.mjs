import { execFileSync } from 'node:child_process'
import { npmPackageArchive } from './npm-package-archive.mjs'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { builtinPackageName, externalPluginRepositories } from '../server/builtin-sources.ts'
import { x as extract } from 'tar'
import { exactVersion, fetchPluginTarball } from '../server/market.ts'
import { describeRelease } from '../server/plugin-releases.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
export const cache = join(root, 'dist', 'official-plugins')
export const lockPath = join(root, 'scripts', 'external-plugin-lock.json')
const ids = Object.keys(externalPluginRepositories).sort()
const json = async path => JSON.parse(await readFile(path, 'utf8'))
const serialize = value => JSON.stringify(value, null, 2) + '\n'
export const archiveFilename = ({ name, version }) => name.slice(1).replace('/', '-') + '-' + version + '.tgz'

const adaptersRepo = 'AUTO-MAS-Cordis-Adapters'
const adaptersUrl = 'https://github.com/AUTO-MASC-Project/' + adaptersRepo
const oldAdaptersUrl = 'https://github.com/AUTO-MAS-Project/' + adaptersRepo

// Published tarballs and previous candidate indexes retain their original repository URL.
function canonicalRepository(url) {
  return url === oldAdaptersUrl ? adaptersUrl : url
}

function validate(rows, candidate) {
  if (!Array.isArray(rows)) throw new Error('Expected an array of official plugin releases')
  const names = new Map(ids.map(id => [builtinPackageName(id), id]))
  const pins = new Map()
  for (const row of rows) {
    const id = names.get(row?.name)
    if (!id && candidate) continue // Combined indexes may also contain the SDK and host packages.
    if (!id || ((!candidate || row.id !== undefined) && row.id !== id) || pins.has(id) || !exactVersion(row.version) ||
        typeof row.integrity !== 'string' || !/^sha512-[A-Za-z0-9+/]{86}==$/u.test(row.integrity)) {
      throw new Error('Invalid or ambiguous official release: ' + row?.name)
    }
    const pin = { id, name: row.name, version: row.version, integrity: row.integrity }
    if (candidate || row.repository !== undefined || row.commit !== undefined) {
      const repo = externalPluginRepositories[id]
      const url = repo === adaptersRepo ? adaptersUrl : 'https://github.com/AUTO-MAS-Project/' + repo
      const independent = 'https://github.com/AUTO-MASC-Project/' + pin.name.split('/').at(-1)
      const source = canonicalRepository(row.repository)
      if (![repo, url, independent].includes(source) || typeof row.commit !== 'string' || !/^[a-f0-9]{40}$/u.test(row.commit)) {
        throw new Error('Invalid official repository or commit for ' + row.name)
      }
      Object.assign(pin, { repository: source === independent ? independent : url, commit: row.commit })
    }
    if (candidate && row.file !== archiveFilename(pin)) throw new Error('Invalid archive filename for ' + row.name)
    pins.set(id, pin)
  }
  const missing = ids.filter(id => !pins.has(id))
  if (missing.length) throw new Error('Missing official releases: ' + missing.join(', '))
  return ids.map(id => pins.get(id))
}

async function readIfPresent(file) {
  try { return await readFile(file) } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

function verified(body, pin) {
  if ('sha512-' + createHash('sha512').update(body).digest('base64') !== pin.integrity) {
    throw new Error('Official plugin SHA-512 mismatch: ' + pin.name + '@' + pin.version)
  }
  return body
}

async function retryWindowsFileOperation(work) {
  for (let attempt = 0; ; attempt++) {
    try { return await work() } catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 5) throw error
      await delay(100 * 2 ** attempt)
    }
  }
}

export async function readBuiltArchive(pin) {
  return verified(await readFile(join(cache, 'archives', archiveFilename(pin))), pin)
}

// Assemble unpublished packages for local integration. Do not promote these digests to registry pins.
async function workspaceArchives() {
  const directory = join(root, 'dist', 'workspace-archives')
  await mkdir(directory, { recursive: true })
  const rows = []
  for (const id of ids) {
    const cwd = join(root, 'external', 'plugin-' + id)
    const { name, version, repository } = await json(join(cwd, 'package.json'))
    if (name !== builtinPackageName(id)) throw new Error('Unexpected workspace package for ' + id)
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim()
    const { archive, integrity } = await npmPackageArchive(cwd)
    await writeFile(join(directory, archiveFilename({ name, version })), archive)
    rows.push({ id, name, version, file: archiveFilename({ name, version }), repository: repository.url.replace(/^git\+/u, '').replace(/\.git$/u, ''), commit, integrity })
  }
  await writeFile(join(directory, 'index.json'), serialize(rows))
  return directory
}

export async function prepareExternalPlugins({ fromWorkspaces = false } = {}) {
  const candidate = fromWorkspaces ? await workspaceArchives() : process.env.MAS_PLUGIN_CANDIDATES
  const archiveDir = candidate || process.env.MAS_PLUGIN_ARCHIVES
  const stable = validate(await json(lockPath), false)
  const pins = candidate ? validate(await json(join(candidate, 'index.json')), true) : stable
  const history = new Map((await json(join(root, 'scripts', 'published-plugin-integrity.json')))
    .map(pin => [pin.name + '@' + pin.version, pin.integrity]))
  for (const pin of stable) history.set(pin.name + '@' + pin.version, pin.integrity)
  for (const pin of pins) {
    const released = history.get(pin.name + '@' + pin.version)
    if (released && released !== pin.integrity) throw new Error('Published package was repacked: ' + pin.name + '@' + pin.version)
  }

  // Build and validate the entire candidate before replacing the previous source-mode cache.
  const parent = dirname(cache)
  await mkdir(parent, { recursive: true })
  const stage = await mkdtemp(join(parent, '.official-plugins-'))
  const previous = join(stage, '.previous')
  const packages = join(stage, 'packages')
  await mkdir(join(packages, 'archives'), { recursive: true })
  try {
    for (const pin of pins) {
      const filename = archiveFilename(pin)
      const local = archiveDir && await readIfPresent(join(archiveDir, filename))
      if (candidate && !local) throw new Error('Missing candidate archive: ' + filename)
      const body = verified(local || await readIfPresent(join(cache, 'archives', filename)) ||
        await fetchPluginTarball(pin.name, pin.version, fetch, { integrity: pin.integrity }), pin)
      // Unpack only SHA-512 verified official archives. npm resolves dependencies at installation.
      const file = join(packages, 'archives', filename)
      const directory = join(packages, pin.id)
      await writeFile(file, body)
      await mkdir(directory)
      await extract({ file, cwd: directory, strip: 1, strict: true,
        filter: (path, entry) => path.startsWith('package/') && ['File', 'Directory'].includes(entry.type) })
      const release = describeRelease(directory, pin.id)
      const manifest = await json(join(directory, 'package.json'))
      if (release.version !== pin.version || release.name !== pin.name || manifest.main !== './dist/index.js') {
        throw new Error('Official plugin entry does not match: ' + pin.name)
      }
      if (pin.repository) {
        const repository = typeof manifest.repository === 'string' ? manifest.repository : manifest.repository?.url
        if (typeof repository !== 'string' || canonicalRepository(repository.replace(/^git\+/u, '').replace(/\.git$/u, '')) !== pin.repository ||
            (manifest.gitHead !== undefined && manifest.gitHead !== pin.commit)) {
          throw new Error('Archive source disagrees with the official release lock: ' + pin.name)
        }
      }
    }
    await writeFile(join(packages, 'plugin-lock.json'), serialize(pins))
    let replaced = true
    try { await retryWindowsFileOperation(() => rename(cache, previous)) } catch (error) {
      if (error.code !== 'ENOENT') throw error
      replaced = false
    }
    try { await retryWindowsFileOperation(() => rename(packages, cache)) } catch (error) {
      if (replaced) await retryWindowsFileOperation(() => rename(previous, cache))
      throw error
    }
    return pins.map(pin => ({ ...pin, directory: join(cache, pin.id) }))
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

export async function promoteExternalLock(plugins) {
  if (!process.env.MAS_PLUGIN_CANDIDATES) throw new Error('Promotion requires MAS_PLUGIN_CANDIDATES with all official archives')
  const pins = plugins.map(({ directory, ...pin }) => pin)
  for (const pin of pins) {
    await fetchPluginTarball(pin.name, pin.version, fetch, { integrity: pin.integrity })
  }
  await writeFile(lockPath, serialize(pins))
}

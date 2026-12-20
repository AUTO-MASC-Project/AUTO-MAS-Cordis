import { execFileSync } from 'node:child_process'
import { npmPack } from './npm-package-archive.mjs'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { builtinPackageName, externalPluginRepositories } from '../server/builtin-sources.ts'
import { x as extract } from 'tar'
import semver from 'semver'
import { describeRelease } from '../server/plugin-releases.ts'

const root = fileURLToPath(new URL('../', import.meta.url))
const cache = join(root, 'dist', 'official-plugins')
const ids = Object.keys(externalPluginRepositories).sort()
const json = async path => JSON.parse(await readFile(path, 'utf8'))
const serialize = value => JSON.stringify(value, null, 2) + '\n'
const archiveFilename = ({ name, version }) => name.slice(1).replace('/', '-') + '-' + version + '.tgz'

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
    if (!id || (row.id !== undefined && row.id !== id) || pins.has(id) || typeof row.version !== 'string' || semver.valid(row.version) !== row.version ||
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
    if (row.file !== archiveFilename(pin)) throw new Error('Invalid archive filename for ' + row.name)
    pins.set(id, pin)
  }
  const missing = ids.filter(id => !pins.has(id))
  if (missing.length) throw new Error('Missing official releases: ' + missing.join(', '))
  return ids.map(id => pins.get(id))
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

// Independent repositories own their builds. Package their outputs using npm
// so local candidates include the very same files as the public releases.
async function workspaceArchives(directory) {
  const workspaces = ids.map(id => join(root, 'external', 'plugin-' + id))
  const packages = await npmPack(workspaces, directory)
  return Promise.all(packages.map(async (pkg, index) => {
    const cwd = workspaces[index]
    const { name, repository } = await json(join(cwd, 'package.json'))
    if (name !== pkg.name || name !== builtinPackageName(ids[index])) throw new Error('Unexpected workspace package for ' + cwd)
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim()
    return { ...pkg, repository: repository.url.replace(/^git\+/u, '').replace(/\.git$/u, ''), commit }
  }))
}

// Only source mode uses the extracted cache. Released runtimes use npm directly.
export async function prepareExternalPlugins({ fromWorkspaces = false, output } = {}) {
  const candidate = !fromWorkspaces && process.env.MAS_PLUGIN_CANDIDATES
  const parent = dirname(cache)
  await mkdir(parent, { recursive: true })
  const stage = await mkdtemp(join(parent, '.official-plugins-'))
  const previous = join(stage, '.previous')
  const packages = join(stage, 'packages')
  const archives = candidate || join(stage, 'archives')
  await mkdir(packages)
  try {
    const runtime = await json(join(root, 'packages', 'runtime', 'package.json'))
    const specs = ids.map(id => {
      const name = builtinPackageName(id)
      return name + '@' + (runtime.dependencies[name] ?? 'latest')
    })
    const rows = fromWorkspaces ? await workspaceArchives(archives)
      : candidate ? await json(join(archives, 'index.json')) : await npmPack(specs, archives)
    const pins = validate(rows, Boolean(fromWorkspaces || candidate))
    const index = []
    if (output) await mkdir(output, { recursive: true })
    for (const pin of pins) {
      const filename = archiveFilename(pin)
      const file = join(archives, filename)
      const body = verified(await readFile(file), pin)
      // Only extract regular files from an integrity-checked npm archive.
      const directory = join(packages, pin.id)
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
          throw new Error('Archive source disagrees with the candidate index: ' + pin.name)
        }
      }
      if (output) {
        await writeFile(join(output, filename), body)
        index.push({ ...pin, file: filename, bytes: body.length })
      }
    }
    if (output) await writeFile(join(output, 'index.json'), serialize(index))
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

export async function copyCandidates(directory, output) {
  let rows
  try { rows = await json(join(directory, 'index.json')) } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  const index = []
  for (const pin of validate(rows, true)) {
    const file = archiveFilename(pin)
    const body = verified(await readFile(join(directory, file)), pin)
    await writeFile(join(output, file), body)
    index.push({ ...pin, file, bytes: body.length })
  }
  return index
}

import { execFileSync } from 'node:child_process'
import { readFile, readdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

// Registers GitHub Actions trusted publishing on npm for packages, so their
// publish.yml workflow can publish without tokens or 2FA prompts. The GitHub
// repository comes from each package's `repository` field. Without arguments
// it covers the packages of this repository; pass plugin repository roots to
// cover external plugins. npm only accepts packages that already exist, so a
// new plugin needs one manual publish first. Each registration asks for 2FA.
// --check lists what npm has registered for each package instead; reading the
// list also asks for 2FA.
const root = fileURLToPath(new URL('../', import.meta.url))
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { file: { type: 'string', default: 'publish.yml' }, 'dry-run': { type: 'boolean' }, check: { type: 'boolean' } },
})
// Trust settings live on the public registry, whatever mirror is configured.
const registry = 'https://registry.npmjs.org/'
// The registry requires the permissions that `--allow-publish` sends, which npm only has since 11.21.
// No caret: Windows runs this through cmd, which treats ^ as an escape.
const trustingNpm = 'npm@11.21.3'
const npm = (args, options) => execFileSync('npm', [...args, '--registry', registry], { shell: process.platform === 'win32', ...options })
const readJson = async path => JSON.parse(await readFile(path, 'utf8'))

async function ownDirectories() {
  const plugins = await readdir(join(root, 'packages', 'plugins'), { withFileTypes: true })
  return [
    join(root, 'packages', 'plugin-sdk'),
    ...plugins.filter(entry => entry.isDirectory()).map(entry => join(root, 'packages', 'plugins', entry.name)).sort(),
    join(root, 'packages', 'runtime'),
  ]
}

function githubRepository(manifest) {
  const url = typeof manifest.repository === 'string' ? manifest.repository : manifest.repository?.url
  const match = /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?\/?$/u.exec(url ?? '')
  return match?.[1]
}

function exists(name) {
  try {
    npm(['view', name, 'name'], { stdio: ['ignore', 'pipe', 'ignore'] })
    return true
  } catch {
    return false
  }
}

const directories = positionals.length ? positionals.map(path => resolve(path)) : await ownDirectories()
const failures = []
for (const directory of directories) {
  const manifest = await readJson(join(directory, 'package.json'))
  const { name } = manifest
  const repository = githubRepository(manifest)
  if (manifest.private) continue
  if (!repository) {
    failures.push(`${name}: package.json has no GitHub repository`)
    continue
  }
  if (!exists(name)) {
    failures.push(`${name}: not on npm yet; publish it once manually, then rerun`)
    continue
  }
  if (values.check) {
    console.log(`\n== ${name} expects ${repository}/${values.file}`)
    try {
      npm(['exec', '--yes', '--registry', registry, '--package', trustingNpm, '--', 'npm', 'trust', 'list', name], { stdio: 'inherit' })
    } catch {
      failures.push(`${name}: could not read its trust configuration`)
    }
    continue
  }
  console.log(`trust ${name} <- ${repository}/${values.file}`)
  if (values['dry-run']) continue
  try {
    npm(['exec', '--yes', '--registry', registry, '--package', trustingNpm, '--',
      'npm', 'trust', 'github', name, '--repository', repository, '--file', values.file, '--allow-publish', '--yes'], { stdio: 'inherit' })
  } catch {
    failures.push(`${name}: npm trust failed (a package that is already trusted fails here too)`)
  }
}
if (failures.length) {
  console.error(`\n${failures.length} package(s) need attention:\n${failures.join('\n')}`)
  process.exitCode = 1
}

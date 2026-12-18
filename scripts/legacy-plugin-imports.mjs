import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { builtinPluginGroup, officialPluginIds } from '../server/builtin-sources.ts'

// These tests predate the repository split. Only redirect imports made by a
// server test itself. The host, package entry points and their dependencies
// continue to use Node's normal resolution.
const legacyThemeTest = new URL('../e2e/theme.spec.ts', import.meta.url).href
const themeFixture = new URL('./legacy-theme-fixture.mjs', import.meta.url).href
const server = fileURLToPath(new URL('../server/', import.meta.url))
const packages = fileURLToPath(new URL('../dist/official-plugins/', import.meta.url))
const overrides = process.env.MAS_OFFICIAL_PLUGIN_WORKSPACES
  ? await (await import('../server/plugin-workspace.ts')).officialWorkspaceOverrides() : new Map()
const adapterIds = officialPluginIds.filter(id => builtinPluginGroup(id) === 'adapter')

export function moduleUrl(id, legacyPath, currentPath) {
  const root = join(overrides.get(id)?.release.root ?? join(packages, id), 'dist')
  for (const path of [currentPath, 'server/' + legacyPath]) {
    const file = join(root, path.replace(/\.ts$/u, '.js'))
    if (existsSync(file)) return pathToFileURL(file).href
  }
  throw new Error(`缺少 ${id} 的历史测试模块 ${legacyPath}，请运行 corepack yarn prepare:plugins`)
}

function adapterUrl(id) {
  const path = `game-plugins/${id}.ts`
  return moduleUrl(id, path, (id === 'maa' ? 'shared/' : 'lib/') + path)
}

function legacyModule(path) {
  if (path === 'game-plugins/index.ts') {
    // Each adapter now exports its own specification. Reconstitute the old
    // aggregate exclusively for suites that inspect the complete catalog.
    const imports = adapterIds.map(id => `import { ${id} } from ${JSON.stringify(adapterUrl(id))}`)
    return 'data:text/javascript,' + encodeURIComponent([...imports, `export const gameAdapters = [${adapterIds.join(',')}]`].join('\n'))
  }
  if (path === 'game-plugins/native.ts') return moduleUrl('baah', path, 'shared/' + path)
  if (path.startsWith('game-plugins/')) {
    const id = basename(path, '.ts')
    if (adapterIds.includes(id)) return adapterUrl(id)
  }
  if (path === 'maa/index.ts' || path === 'maa/project.ts') return moduleUrl('maafw', path, 'shared/' + path)
  if (path === 'system-logs.ts') return moduleUrl('logger', path, 'lib/' + path)
  if (path.startsWith('community/') && !existsSync(join(server, path))) return moduleUrl('community', path, 'lib/' + path)
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL === legacyThemeTest && specifier === 'node:fs/promises') {
      return { url: themeFixture, shortCircuit: true }
    }
    if (specifier.startsWith('.') && context.parentURL?.startsWith('file:')) {
      const parent = fileURLToPath(context.parentURL)
      if (parent.startsWith(server) && parent.endsWith('.test.ts')) {
        const path = relative(server, resolve(dirname(parent), specifier)).split(sep).join('/')
        const url = legacyModule(path)
        if (url) return { url, shortCircuit: true }
      }
    }
    return nextResolve(specifier, context)
  },
})

import { cp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import vue from '@vitejs/plugin-vue'
import { build } from 'vite'
import { builtinPackageName, builtinSources, defaultPluginIds, externalPluginRepositories, officialPluginIds } from '../server/builtin-sources.ts'
import { archiveFilename, prepareExternalPlugins } from './external-plugin-archives.mjs'
import { npmPackageArchive } from './npm-package-archive.mjs'
import { writeSetupRelease } from './setup-release.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const license = join(root, 'LICENSE')
const sourceRoot = join(root, 'server')
const release = join(root, 'dist', 'release')
const workspace = (id) => join(root, 'packages', 'plugins', id)
const sources = { ...builtinSources, hmr: './plugin-hmr.ts' }
const storageDrivers = new Set(['storage-mysql', 'storage-postgres', 'storage-mongodb'])
const readJson = async path => JSON.parse(await readFile(path, 'utf8'))
const portable = path => path.replaceAll('\\', '/')
const relativeTypescript = /(['"])(\.\.?\/[^'"\r\n]+?\.ts)\1/gu

async function clearOutput(path) {
  const real = await realpath(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (!real) return
  const inside = relative(await realpath(root), real)
  if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new Error(`Unsafe build output: ${real}`)
  await rm(path, { recursive: true, force: true })
}

const clients = {
  scheduler: { scheduler: 'SchedulerPage', workflows: 'WorkflowPage', 'queue-editor': 'QueueEditorPage' },
  scripts: { scripts: 'ScriptsPage' },
  environment: { environment: 'EnvironmentWorkbench' },
  plans: { plans: 'PlansPage' },
  history: { history: 'HistoryPage', 'history-run': 'HistoryRunPage' },
}

async function write(path, contents) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, contents)
}

const builtSource = new Map()
async function compile(file) {
  if (builtSource.has(file)) return builtSource.get(file)
  const code = await readFile(file, 'utf8')
  const js = ts.transpileModule(code, { fileName: file, compilerOptions: {
    target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext, verbatimModuleSyntax: true,
  } }).outputText
  const dependencies = file === join(sourceRoot, 'builtin-sources.ts') ? []
    : [...js.matchAll(relativeTypescript)].map(match => resolve(dirname(file), match[2]))
  const result = { js: js.replace(relativeTypescript, (_, quote, path) => `${quote}${path.slice(0, -3)}.js${quote}`), dependencies }
  builtSource.set(file, result)
  return result
}

async function copyGraph(entries, destination) {
  const seen = new Set()
  async function visit(file) {
    if (seen.has(file)) return
    seen.add(file)
    const path = relative(sourceRoot, file)
    if (path.startsWith('..')) throw new Error(`Plugin source escapes server/: ${file}`)
    const { js, dependencies } = await compile(file)
    await write(join(destination, path.replace(/\.ts$/u, '.js')), js)
    for (const dependency of dependencies) await visit(dependency)
  }
  for (const file of entries) await visit(file)
}

async function buildClient(id, pages, destination) {
  const entry = join(root, 'dist', 'package-clients', `${id}.ts`)
  const imports = Object.entries(pages).map(([name, page], index) =>
    `import View${index} from ${JSON.stringify(portable(join(root, 'web', 'plugin-pages', `${page}.vue`)))};`)
  const views = Object.keys(pages).map((name, index) => `${JSON.stringify(`builtin:${name}`)}: View${index}`)
  await write(entry, `import { createApp, h, shallowRef, type Component } from 'vue';
        import ElementPlus from 'element-plus';
        import type { Page } from '../../web/api';
        ${imports.join('\n')}
        const views: Record<string, Component> = {${views.join(',')}};
        type PageContext = { page: Page; refresh: number; changed(): void; navigate(href: string): void };
        export function mount(element: HTMLElement, context: PageContext) {
          const View = context.page.view && views[context.page.view];
          if (!View) throw new Error('插件客户端不支持当前页面');
          const revision = shallowRef(context.refresh);
          const link = document.createElement('link');
          link.rel = 'stylesheet';
          link.href = new URL('./style.css', import.meta.url).href;
          document.head.append(link);
          const app = createApp({ render: () => h(View, {
            page: context.page, refresh: revision.value, onChanged: context.changed, onNavigate: context.navigate,
          }) });
          app.use(ElementPlus);
          app.mount(element);
          return { update: () => { revision.value = context.refresh }, dispose: () => { app.unmount(); link.remove() } };
        }`)
  await build({ root, base: './', configFile: false, logLevel: 'error', publicDir: false, plugins: [vue()],
    define: { 'process.env.NODE_ENV': JSON.stringify('production') },
    build: { emptyOutDir: true, outDir: destination, license: { fileName: 'THIRD-PARTY-LICENSES.md' },
      lib: { entry, formats: ['es'], fileName: () => 'index.js', cssFileName: 'style' } } })
  const css = join(destination, 'style.css')
  try { await readFile(css) } catch (error) {
    if (error.code !== 'ENOENT') throw error
    await write(css, '')
  }
  process.stdout.write(`Built client ${id}\n`)
}

async function buildPlugin(id, source) {
  const directory = workspace(id)
  const metadata = await readJson(join(directory, 'package.json'))
  if (metadata.name !== builtinPackageName(id) || metadata.autoMas?.id !== id || metadata.autoMas?.abi !== 1) {
    throw new Error(`Invalid workspace manifest for ${id}`)
  }
  for (const [name, range] of Object.entries(metadata.autoMas.hostDependencies ?? {})) {
    if (/^v?\d+\.\d+\.\d+$/u.test(String(range).trim())) {
      throw new Error(`${id} 的宿主依赖 ${name} 写成了精确版本 ${range}：补丁兼容请改为 ~${range}，确需锁定请写 =${range}`)
    }
  }
  const dist = join(directory, 'dist')
  await clearOutput(dist)
  const server = join(dist, 'server')
  await copyGraph([resolve(sourceRoot, source)], server)
  const from = `./server/${source.replace(/^\.\//u, '').replace(/\.ts$/u, '.js')}`
  await write(join(dist, 'index.js'), id === 'hmr' ? `export { createHmrFeature } from ${JSON.stringify(from)};\n`
    : `export { default } from ${JSON.stringify(from)};\n`)
  const iconPath = join('builtin-plugins', 'icons', `${id}.png`)
  const icon = await readFile(join(sourceRoot, iconPath)).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (icon) await write(join(server, iconPath), icon)
  if (id === 'webui') await cp(join(root, 'dist', 'web'), join(dist, 'web'), { recursive: true })
  if (clients[id]) await buildClient(id, clients[id], join(dist, 'client'))
  await cp(license, join(dist, 'LICENSE'))
  return { id, name: metadata.name, version: metadata.version, directory }
}

execFileSync(process.execPath, [join(root, 'packages', 'plugin-sdk', 'build.mjs')], { cwd: root, stdio: 'inherit' })
await build({ root })
const manifests = await readdir(join(root, 'packages', 'plugins'), { withFileTypes: true })
const workspaceIds = []
for (const entry of manifests.filter(item => item.isDirectory())) {
  try { await readFile(join(workspace(entry.name), 'package.json')); workspaceIds.push(entry.name) }
  catch (error) { if (error.code !== 'ENOENT') throw error }
}
if (Object.keys(sources).length !== workspaceIds.length || workspaceIds.some(id => !Object.hasOwn(sources, id))) {
  throw new Error('Local plugin workspaces must match the retained source catalog')
}

// During a breaking upgrade the previous external pins may still require
// the old host. Build only the local packages until the new pins are public.
if (process.argv.includes('--local-plugins-only')) {
  const directory = join(root, 'dist', 'local-plugin-archives')
  await clearOutput(directory)
  const index = []
  for (const [id, source] of Object.entries(sources)) {
    const plugin = await buildPlugin(id, source)
    const { archive, integrity, bytes } = await npmPackageArchive(plugin.directory)
    const file = archiveFilename(plugin)
    await write(join(directory, file), archive)
    index.push({ name: plugin.name, version: plugin.version, file, integrity, bytes })
    console.log(file, integrity)
  }
  await write(join(directory, 'index.json'), JSON.stringify(index, null, 2) + '\n')
} else {
  await clearOutput(release)
  const runtimeDir = join(root, 'packages', 'runtime')
  const runtime = await readJson(join(runtimeDir, 'package.json'))
  const releaseManifest = await readJson(join(root, 'package.json'))
  if (runtime.version !== releaseManifest.version) throw new Error('Runtime and distribution versions must match')
  await clearOutput(join(runtimeDir, 'dist'))
  await copyGraph([join(sourceRoot, 'main.ts')], join(runtimeDir, 'dist', 'server'))
  await cp(license, join(runtimeDir, 'dist', 'LICENSE'))
  const hostMetadata = `${JSON.stringify({ name: runtime.name, version: runtime.version, type: 'module',
    compatibilityPlugins: process.env.MAS_COMPAT_PLUGIN_BUNDLE === '1' })}\n`
  await write(join(runtimeDir, 'dist', 'package.json'), hostMetadata)
  await write(join(release, 'package.json'), hostMetadata)
  await cp(license, join(release, 'LICENSE'))
  const serverEntry = join(runtimeDir, 'dist', 'server', 'main.js')
  await write(serverEntry, `#!/usr/bin/env node\n${await readFile(serverEntry, 'utf8')}`)
  await cp(join(runtimeDir, 'dist', 'server'), join(release, 'server'), { recursive: true })
  const plugins = await prepareExternalPlugins()
  for (const [id, source] of Object.entries(sources)) plugins.push(await buildPlugin(id, source))
  const byId = new Map(plugins.map(plugin => [plugin.id, plugin]))
  if (byId.size !== officialPluginIds.length || officialPluginIds.some(id => !byId.has(id))) {
    throw new Error('Official plugin archives and local workspaces do not cover the catalog')
  }
  for (const { id, directory } of plugins) {
    if (!defaultPluginIds.has(id) && id !== 'desktop' && !storageDrivers.has(id) && process.env.MAS_COMPAT_PLUGIN_BUNDLE !== '1') continue
    const target = join(release, 'packages', id)
    if (Object.hasOwn(externalPluginRepositories, id)) {
      // An external tarball may ship its dependencies alongside dist/.
      await cp(directory, target, { recursive: true })
    } else {
      await mkdir(target, { recursive: true })
      await cp(join(directory, 'dist'), join(target, 'dist'), { recursive: true })
      await cp(join(directory, 'package.json'), join(target, 'package.json'))
    }
    if (storageDrivers.has(id)) await cp(target, join(runtimeDir, 'dist', 'packages', id), {
      recursive: true,
      // The published driver archive stays intact. Its vendored test suites are not needed in the runtime.
      filter: file => !/(?:^|\/)(?:tests?|__tests__)(?:\/|$)|\.(?:spec|test)\.[cm]?[jt]s(?:\.map)?$/u.test(portable(relative(target, file))),
    })
  }
  await writeSetupRelease(root, officialPluginIds.map(id => byId.get(id)), [join(runtimeDir, 'dist'), release])
  console.log(`Built ${runtime.name} with ${workspaceIds.length} local plugins and ${plugins.length - workspaceIds.length} verified external releases`)
}

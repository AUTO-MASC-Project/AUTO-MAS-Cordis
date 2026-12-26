import { cp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import vue from '@vitejs/plugin-vue'
import { build } from 'vite'
import { builtinPackageName, builtinSources, defaultPluginIds } from '../server/builtin-sources.ts'
import { prepareExternalPlugins } from './external-plugin-archives.mjs'
import { npmPack } from './npm-package-archive.mjs'
import semver from 'semver'

const root = fileURLToPath(new URL('../', import.meta.url))
const license = join(root, 'LICENSE')
const sourceRoot = join(root, 'server')
const release = join(root, 'dist', 'release')
const workspace = (id) => join(root, 'packages', 'plugins', id)
const sources = { ...builtinSources, hmr: './plugin-hmr.ts' }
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
  scheduler: { scheduler: 'SchedulerPage', 'queue-editor': 'QueueEditorPage' },
  workflow: { workflows: 'WorkflowPage', 'workflow-editor': 'WorkflowEditorPage', 'workflow-nodes': 'WorkflowNodesPage' },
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
  if (!metadata.peerDependencies?.['@auto-mas/runtime'] || metadata.autoMas.hostDependencies) {
    throw new Error('Declare standard npm dependencies and a Runtime peer for ' + id)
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
  // The workspaces load cursors and sounds next to their own module.
  if (id === 'workflow') await cp(join(root, 'dist', 'web', 'blockly-media'), join(dist, 'client', 'media'), { recursive: true })
  await cp(license, join(dist, 'LICENSE'))
  return { id, name: metadata.name, version: metadata.version, directory }
}

// Match the standalone SDK workflow. Vite includes cwd-relative source paths in chunk hashes.
const sdkRoot = join(root, 'packages', 'plugin-sdk')
execFileSync(process.execPath, ['build.mjs'], { cwd: sdkRoot, stdio: 'inherit' })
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

const plugins = []
for (const [id, source] of Object.entries(sources)) plugins.push(await buildPlugin(id, source))

if (process.argv.includes('--local-plugins-only')) {
  const directory = join(root, 'dist', 'local-plugin-archives')
  await clearOutput(directory)
  const index = await npmPack(plugins.map(plugin => plugin.directory), directory)
  await write(join(directory, 'index.json'), JSON.stringify(index, null, 2) + '\n')
} else {
  await clearOutput(release)
  const runtimeDir = join(root, 'packages', 'runtime')
  const runtime = await readJson(join(runtimeDir, 'package.json'))
  const releaseManifest = await readJson(join(root, 'package.json'))
  if (runtime.version !== releaseManifest.version) throw new Error('Runtime and distribution versions must match')
  // Optional joint builds include independent repositories as integration candidates.
  // The standard Runtime build never fetches, repackages or pins their releases.
  const fromWorkspaces = process.argv.includes('--from-workspaces')
  if (fromWorkspaces || process.env.MAS_PLUGIN_CANDIDATES) {
    plugins.push(...await prepareExternalPlugins({ fromWorkspaces, output: join(release, 'external') }))
  }
  for (const id of defaultPluginIds) {
    const name = builtinPackageName(id)
    const range = runtime.dependencies[name]
    const plugin = plugins.find(plugin => plugin.id === id)
    if (!range || !semver.validRange(range) || (plugin && !semver.satisfies(plugin.version, range))) {
      throw new Error('Missing or incompatible Runtime dependency: ' + name)
    }
  }
  const sdk = await readJson(join(sdkRoot, 'package.json'))
  if (!semver.satisfies(sdk.version, runtime.dependencies[sdk.name])) throw new Error('Incompatible SDK dependency')
  await clearOutput(join(runtimeDir, 'dist'))
  await copyGraph([join(sourceRoot, 'main.ts'), join(sourceRoot, 'environment-install.ts')], join(runtimeDir, 'dist', 'server'))
  await cp(license, join(runtimeDir, 'dist', 'LICENSE'))
  const hostMetadata = JSON.stringify({ name: runtime.name, version: runtime.version, type: 'module' }) + '\n'
  await write(join(runtimeDir, 'dist', 'package.json'), hostMetadata)
  const serverEntry = join(runtimeDir, 'dist', 'server', 'main.js')
  await write(serverEntry, '#!/usr/bin/env node\n' + await readFile(serverEntry, 'utf8'))
  console.log('Built ' + runtime.name + ' with ' + plugins.length + ' plugin packages')
}

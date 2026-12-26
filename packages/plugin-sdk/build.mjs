import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { build } from 'vite'

const sdk = dirname(fileURLToPath(import.meta.url))
const root = resolve(sdk, '../..')
const dist = join(sdk, 'dist')
const manifest = JSON.parse(await readFile(join(sdk, 'package.json'), 'utf8'))
const serverEntries = Object.keys(manifest.exports).filter(name => name.startsWith('./server/'))
const options = {
  target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
  declaration: true, emitDeclarationOnly: true, newLine: ts.NewLineKind.LineFeed, skipLibCheck: true, strict: true, types: ['node'],
  allowImportingTsExtensions: true, rewriteRelativeImportExtensions: true,
  rootDir: root, outDir: join(dist, 'types'),
}

async function write(destination, value) {
  await mkdir(dirname(destination), { recursive: true })
  await writeFile(destination, value)
}

const browserFiles = new Set()
async function copyBrowser(file) {
  if (browserFiles.has(file)) return
  browserFiles.add(file)
  if (!file.startsWith(join(root, 'web') + '/') && !file.startsWith(join(root, 'web') + '\\')) return
  const source = await readFile(file, 'utf8')
  const publicSource = source.replace(/\r\n/gu, '\n').replace(/(['"])\.\.\/server\/(schema|ui|fields|field-forms)\1/gu, "'@auto-mas/plugin-sdk/server/$2'")
  await write(join(dist, relative(root, file)), publicSource)
  // Vue SFCs can contain CSS @imports and Vite worker imports in addition to script imports.
  for (const [, specifier] of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*|@import\s*)['"](\.[^'"]+)['"]/gu)) {
    const path = resolve(dirname(file), specifier.split('?')[0])
    const next = extname(path) ? path : [path + '.ts', path + '.vue'].find(candidate => existsSync(candidate))
    if (next && existsSync(next)) await copyBrowser(next)
  }
}

await rm(dist, { recursive: true, force: true })
const entries = serverEntries.map(name => resolve(sdk, 'src', name + '.ts'))
if (!entries.length) throw new Error('The SDK must declare its public server modules')
const program = ts.createProgram(entries, options)
const result = program.emit()
if (result.emitSkipped || result.diagnostics.some(diagnostic => diagnostic.category === ts.DiagnosticCategory.Error)) {
  throw new Error(ts.formatDiagnostics(result.diagnostics, { getCurrentDirectory: () => root, getCanonicalFileName: path => path, getNewLine: () => '\n' }))
}
// Export only the functions needed by plugins. Shared chunks preserve error and schema identities.
await build({ root, configFile: false, publicDir: false, logLevel: 'warn', build: {
  ssr: true, target: 'node24', minify: false, emptyOutDir: false, outDir: dist,
  rolldownOptions: {
    input: Object.fromEntries(serverEntries.map((name, i) => [name.slice(2), entries[i]])),
    external: id => id.startsWith('node:') || ['tar', 'cordis', 'schemastery'].includes(id),
    output: { format: 'es', entryFileNames: '[name].js', chunkFileNames: 'lib/[name]-[hash].js' },
  },
} })
for (const name of Object.keys(manifest.exports).filter(name => name.startsWith('./web/'))) {
  await copyBrowser(resolve(root, extname(name) ? name : name + '.ts'))
}
await write(join(sdk, 'LICENSE'), (await readFile(join(root, 'LICENSE'), 'utf8')).replace(/\r\n/gu, '\n'))

import { execFileSync } from 'node:child_process'
import { lstat, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const projectRoot = fileURLToPath(new URL('../', import.meta.url))
const keyword = 'auto-mas-plugin'
const prefix = `${keyword}-`
const usage = 'npm run plugin:new -- [插件名称] [--description <中文简介>] [--author <公开署名>] [--no-git] [--data-dir <目录>] [--register <本机 WebUI URL>]'
export const workspaceYarnVersion = '4.14.1'

export async function hostCheckout(path) {
  for (const directory of [path, join(path, 'cordis-mas')]) {
    const entries = await Promise.all(['scripts/dev.mjs', 'server/main.ts'].map(file => stat(join(directory, file)).catch(() => undefined)))
    if (entries.every(entry => entry?.isFile())) return directory
  }
  throw new Error('找不到 MASuzuran 源码入口，请检查宿主路径。')
}

function pluginName(value) {
  const match = /^(?:(@[a-z0-9]+(?:-[a-z0-9]+)*)\/)?([a-z0-9]+(?:-[a-z0-9]+)*)$/u.exec(value ?? '')
  if (!match) throw new Error('插件名称须由小写字母、数字和连字符组成，可包含 npm 作用域')
  const [, scope, input] = match
  const slug = input.startsWith(prefix) ? input.slice(prefix.length) : input
  const id = `plugin-${scope ? `${scope.slice(1)}--` : ''}${slug}`
  if (!slug || id.length > 90) throw new Error('请使用更短的插件名称')
  return { packageName: `${scope ? `${scope}/` : ''}${prefix}${slug}`, id, title: slug }
}

function pluginDescription(value) {
  const description = value?.trim()
  if (description && /[\r\n\u2028\u2029]/u.test(description)) throw new Error('插件简介须为一行文本')
  return description || undefined
}

function defaultAuthor() {
  try {
    return execFileSync('git', ['config', 'user.name'], { encoding: 'utf8', stdio: 'pipe' }).trim()
  } catch {
    return ''
  }
}

async function promptPlugin(description, author) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error(`非交互环境须指定插件名称。\n${usage}`)
  const prompt = createInterface({ input: process.stdin, output: process.stdout })
  const abort = new AbortController()
  prompt.once('close', () => abort.abort())
  try {
    const name = await prompt.question('插件名称（可用 @scope/name）：', { signal: abort.signal })
    const plugin = pluginName(name.trim())
    const summary = description ?? await prompt.question('中文简介（可留空）：', { signal: abort.signal })
    const credit = author ?? await prompt.question('公开署名（回车使用 Git 用户名）：', { signal: abort.signal })
    return { ...plugin, description: pluginDescription(summary), author: credit.trim() || defaultAuthor() }
  } catch (error) {
    if (abort.signal.aborted) return undefined
    throw error
  } finally {
    prompt.close()
  }
}

function registrationOrigin(value) {
  if (value === undefined) return undefined
  const url = URL.parse(value)
  if (!url || !['http:', 'https:'].includes(url.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('--register 需要本机 WebUI 的根地址，例如 http://127.0.0.1:5141')
  }
  return url.origin
}

async function isWorkspace() {
  const marker = await lstat(join(projectRoot, '.masc-workspace.json')).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  return marker?.isFile() ?? false
}

export async function linkYarnWorkspace(directory) {
  const corepack = process.env.COREPACK_ROOT
  const agent = process.env.npm_config_user_agent ?? ''
  if (!corepack || !agent.startsWith(`yarn/${workspaceYarnVersion} `)) return false
  const cli = join(corepack, 'dist', 'corepack.js')
  if (!(await stat(cli).catch(() => undefined))?.isFile()) return false
  try {
    execFileSync(process.execPath, [cli, 'yarn', 'install', '--mode=skip-build'], {
      cwd: directory,
      env: { ...process.env, COREPACK_ENABLE_NETWORK: '0', YARN_ENABLE_NETWORK: '0', YARN_ENABLE_IMMUTABLE_INSTALLS: '0' },
      stdio: 'pipe',
    })
    return true
  } catch { return false }
}

export function initializeGit(directory, projectType) {
  try {
    const names = execFileSync('git', ['rev-parse', '--local-env-vars'], { cwd: directory, encoding: 'utf8', stdio: 'pipe' })
    const repoVariables = new Set(names.trim().split(/\s+/u))
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !repoVariables.has(name.toUpperCase())))
    execFileSync('git', ['init', '--quiet', '--initial-branch=main'], { cwd: directory, env, stdio: 'pipe' })
  } catch (error) {
    throw new Error(`无法初始化${projectType} Git 仓库：${error.stderr?.toString().trim() || error.message}`)
  }
}

export async function writeProject(target, files, prepare) {
  await mkdir(dirname(target), { recursive: true })
  const parent = await realpath(dirname(target))
  const directory = join(parent, basename(target))
  try {
    await mkdir(directory)
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error(`目标已存在（${directory}）。请选择新目录。`)
    throw error
  }
  try {
    for (const [name, contents] of Object.entries(files)) {
      const file = join(directory, name)
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, contents, { flag: 'wx' })
    }
    await prepare?.(directory)
    return directory
  } catch (error) {
    const path = await realpath(directory).catch(() => undefined)
    if (path === directory && dirname(path) === parent && relative(parent, path) === basename(directory)) {
      await rm(path, { recursive: true, force: true }).catch(() => undefined)
    }
    throw error
  }
}

async function pluginFiles({ packageName, id, title, description, author }, runtimeVersion, agents) {
  const json = JSON.stringify
  const main = './dist/index.js'
  return {
    // Plugin development rules ship with the SDK, so every plugin repository gets the same copy.
    'AGENTS.md': agents,
    '.github/workflows/publish.yml': await readFile(new URL('./templates/publish.yml', import.meta.url), 'utf8'),
    'package.json': json({
      name: packageName, version: '0.1.0', description, author: { name: author }, type: 'module', main,
      exports: { 'mas-development': './index.ts', types: './dist/index.d.ts', default: main },
      files: ['dist'], keywords: [keyword], engines: { node: '>=24' },
      peerDependencies: { '@auto-mas/runtime': `^${runtimeVersion}` },
      peerDependenciesMeta: { '@auto-mas/runtime': { optional: true } },
      scripts: { build: 'tsc && node scripts/copy-assets.mjs', prepack: 'npm run build' },
      devDependencies: { '@types/node': '^24.0.0', typescript: '^6.0.2' },
      mas: {
        hidden: false, status: 'developing', category: '', description: description && { zh: description }, locales: description ? ['zh'] : [],
        services: { required: ['mas.ui'] },
        levels: [
          { kind: 'page', label: title, detail: `/${id}`, level: 4 },
          { kind: 'operation', label: `${id}.count`, level: 4 },
          { kind: 'operation', label: `${id}.increment`, level: 4 },
        ],
      },
    }, null, 2) + '\n',
    'tsconfig.json': json({
      compilerOptions: {
        target: 'ES2024', module: 'NodeNext', lib: ['ES2024', 'DOM'], types: ['node'],
        rootDir: '.', outDir: 'dist', declaration: true,
        strict: true, skipLibCheck: true, noEmitOnError: true, verbatimModuleSyntax: true,
        rewriteRelativeImportExtensions: true,
      },
      include: ['index.ts', 'client/**/*.ts'],
    }, null, 2) + '\n',
    'scripts/copy-assets.mjs': `import { copyFile } from 'node:fs/promises'

await copyFile(new URL('../client/style.css', import.meta.url), new URL('../dist/client/style.css', import.meta.url))
`,
    '.gitignore': `node_modules/
dist/
*.log
.env
.env.*
!.env.example
`,
    'index.ts': `import { fileURLToPath } from 'node:url'

type CounterHandler = () => { count: number }
type CounterPage = {
  id: string
  path: string
  title: string
  icon: string
  view: string
  /** 可见的最低等级：2 用户、3 管家、4 管理员。不写时为 4。 */
  level?: 1 | 2 | 3 | 4 | 5
  components: []
}

type PluginContext = {
  get(service: 'mas.ui'): {
    client(ctx: PluginContext, id: string, options: { root: string; entry: string; ownerPage?: string }): void
    scope(ctx: PluginContext, page: CounterPage, queries: Record<string, CounterHandler>, actions: Record<string, CounterHandler>,
      access?: { level?: 1 | 2 | 3 | 4 | 5 }): void
  }
  /** 第一个参数是格式串，变量用 %s、%d 传入。 */
  logger(name: string): Record<'error' | 'warn' | 'info' | 'debug', (format: string, ...args: unknown[]) => void>
}

export default {
  name: ${json(packageName)},
  inject: ['mas.ui'],
  apply(ctx: PluginContext) {
    const ui = ctx.get('mas.ui')
    // error：要用户处理；warn：已降级或会重试；info：关键节点；debug：排查细节，终端默认不显示。
    const logger = ctx.logger(${json(id)})
    let count = 0
    ui.client(ctx, ${json(id)}, {
      ownerPage: ${json(id)}, // 浏览器模块跟随所属页面的等级
      root: fileURLToPath(new URL('./client/', import.meta.url)),
      entry: new URL(import.meta.url).pathname.endsWith('.ts') ? 'index.ts' : 'index.js',
    })
    ui.scope(ctx, {
      id: ${json(id)},
      path: ${json('/' + id)},
      title: ${json(title)},
      icon: 'box',
      view: ${json(id)},
      components: [],
    }, {
      [${json(id + '.count')}]: () => ({ count }),
    }, {
      [${json(id + '.increment')}]: () => {
        count++
        logger.debug('计数增加到 %d', count)
        return { count }
      },
    }, { level: 4 }) // 页面、查询和动作的最低等级。改为 2 后，拥有游戏账号授权的用户也能看到和操作。
    logger.info('插件已加载')
  },
}
`,
    'client/index.ts': `type Counter = { count: number }
type Request = <T>(id: string, input?: unknown) => Promise<T>
type ViewContext = { query: Request; act: Request; signal: AbortSignal }

export async function mount(element: HTMLElement, { query, act, signal }: ViewContext) {
  const count = document.createElement('p')
  count.setAttribute('role', 'status')
  const increase = document.createElement('button')
  increase.type = 'button'
  increase.textContent = '增加计数'
  const error = document.createElement('p')
  error.setAttribute('role', 'alert')
  const panel = document.createElement('section')
  panel.setAttribute('aria-label', '插件示例')
  panel.className = 'masc-plugin-sample'
  const style = document.createElement('link')
  style.rel = 'stylesheet'
  style.href = new URL('./style.css', import.meta.url).href
  panel.append(count, increase, error)
  element.replaceChildren(style, panel)

  const render = (result: Counter) => { if (!signal.aborted) count.textContent = '当前计数 ' + result.count }
  async function update() { render(await query<Counter>(${json(id + '.count')})) }
  increase.addEventListener('click', async () => {
    if (increase.disabled) return
    increase.disabled = true
    error.textContent = ''
    try {
      render(await act<Counter>(${json(id + '.increment')}))
    } catch (cause) {
      if (!signal.aborted) error.textContent = cause instanceof Error ? cause.message : '操作失败'
    } finally {
      increase.disabled = false
    }
  }, { signal })

  await update()
  return { update, dispose: () => element.replaceChildren() }
}
`,
    'client/style.css': `.masc-plugin-sample {
  display: grid;
  justify-items: start;
  gap: 12px;
  padding: 16px;
  border: 1px solid var(--mas-border);
  border-radius: 12px;
  background: var(--mas-surface);
  color: var(--mas-text);
}
.masc-plugin-sample button {
  min-height: 34px;
  padding: 5px 10px;
  border: 1px solid var(--mas-border);
  border-radius: 7px;
  background: var(--mas-hover);
  color: inherit;
  cursor: pointer;
}
.masc-plugin-sample [role="alert"] { color: var(--mas-danger); }
.masc-plugin-sample [role="alert"]:empty { display: none; }
`,
    'README.md': `# ${packageName}\n\n本插件支持 Runtime ^${runtimeVersion}。普通运行库放在 dependencies 中，宿主共享的 SDK 与 Cordis 等按使用情况声明 peerDependencies。请在独立 npm 项目中使用严格 peer 校验验证归档。\n\n页面和操作默认只有管理员（4 级）可用，在 index.ts 的 ui.scope 最后一个参数修改等级。发布前在「插件详情 → 权限等级」选择「复制为发布清单」，粘贴到 package.json 的 mas.levels，并在 mas.services 列出用到的服务。规则见 MASuzuran 仓库的 docs/contracts/access.md。\n`,
  }
}

async function registerPlugin(origin, id, input) {
  const token = process.env.MAS_TOKEN
  const response = await fetch(new URL('/api/ui/v1/actions', origin), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ id, input: { ...input, trusted: true } }),
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  })
  const result = await response.json().catch(() => null)
  if (!response.ok || typeof result?.data?.id !== 'string') {
    throw new Error(result?.error ?? `HTTP ${response.status}`)
  }
  return result.data.id
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      description: { type: 'string' }, author: { type: 'string' }, 'no-git': { type: 'boolean', short: 'G' }, 'data-dir': { type: 'string' },
      register: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    },
  })
  if (values.help) { console.log(usage); return }
  if (positionals.length > 1) throw new Error(usage)
  const origin = registrationOrigin(values.register)
  const description = pluginDescription(values.description)
  const author = values.author?.trim()
  const plugin = positionals.length
    ? { ...pluginName(positionals[0]), description, author: author ?? defaultAuthor() }
    : await promptPlugin(description, author)
  if (!plugin) return
  if (!plugin.author) console.warn('未设置开发者，请在发布前填写 package.json 的 author.name。')
  const workspaceData = await isWorkspace() ? join(projectRoot, '.mas-data') : undefined
  const host = workspaceData ? await hostCheckout(resolve(process.env.MASC_HOST_DIR ||
    JSON.parse(await readFile(join(projectRoot, '.masc-host.json'), 'utf8')).host)) : projectRoot
  const runtime = JSON.parse(await readFile(join(host, 'packages', 'runtime', 'package.json'), 'utf8'))
  const data = values['data-dir'] === undefined ? workspaceData : resolve(values['data-dir'])
  const source = `dev/${plugin.id}/index.ts`
  const target = data ? join(data, 'plugins', 'dev', plugin.id) : join(projectRoot, 'external', plugin.id)
  const prepare = !data && !values['no-git'] ? directory => initializeGit(directory, '插件') : undefined
  const agents = await readFile(join(host, 'packages', 'plugin-sdk', 'AGENTS.md'), 'utf8')
  const directory = await writeProject(target, await pluginFiles(plugin, runtime.version, agents), prepare)
  console.log(`已创建 ${plugin.packageName}（${directory}）`)
  if (workspaceData && data === workspaceData && !await linkYarnWorkspace(projectRoot)) {
    console.log('使用 Yarn 操作新插件包前，请在工作区运行 corepack yarn install。')
  }
  const registrationHelp = data ? `在使用同一数据目录的 WebUI 打开「插件管理 → 加载插件」，选择 ${plugin.packageName}。`
    : `运行 npm run dev，在「插件管理 → 加载插件」中选择 ${plugin.packageName}。`
  if (!origin) {
    console.log(registrationHelp)
    return
  }
  try {
    const id = data
      ? await registerPlugin(origin, 'plugins.install', { name: plugin.packageName, source })
      : await registerPlugin(origin, 'plugins.workspace-register', { folder: plugin.id })
    console.log(`已登记 ${id}，可在插件配置中启用。`)
  } catch (error) {
    throw new Error(`登记失败，生成的源码已保留。${registrationHelp}${error.message}`)
  }
}

const isMain = import.meta.main ?? (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
if (isMain) main().catch(error => {
  console.error(error.message)
  process.exitCode = 1
})

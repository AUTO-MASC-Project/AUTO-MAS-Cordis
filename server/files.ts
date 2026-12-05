import { createHash } from 'node:crypto'
import { lstat, mkdir, mkdtemp, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Context } from 'cordis'

export interface PluginFiles {
  /** Create a persistent directory below this plugin's namespace. */
  data(...segments: string[]): Promise<string>
  /** Create the directory for one hosting script and account. */
  account(scriptId: string, accountId: string): Promise<string>
  /** Create a unique work directory. The caller removes it after use. */
  work(): Promise<string>
}

export interface MasFiles {
  forPlugin(id: string): PluginFiles
}

function checkSegment(value: string) {
  if (typeof value !== 'string' || !value || value.length > 255 || value === '.' || value === '..'
    || /[<>:"/\\|?*\u0000-\u001f]/u.test(value) || /[. ]$/u.test(value)
    || /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³])(?:\.|$)/iu.test(value)) {
    throw new Error('插件文件目录需要有效的单个目录名')
  }
}

async function childDirectory(parent: string, name: string) {
  const path = join(parent, name)
  try { await mkdir(path, { mode: 0o700 }) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error }
  const info = await lstat(path)
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('插件文件目录包含链接或普通文件')
  return path
}

export function createMasFiles(dataDir: string): MasFiles {
  const root = resolve(dataDir)
  return {
    forPlugin(id) {
      if (typeof id !== 'string' || !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(id)) {
        throw new Error('插件文件命名空间需要稳定的插件 ID 或 npm 包名')
      }
      const namespace = id.split('/')
      namespace.forEach(checkSegment)
      async function data(...segments: string[]) {
        segments.forEach(checkSegment)
        await mkdir(root, { recursive: true, mode: 0o700 })
        let path = await realpath(root)
        for (const part of ['plugin-data', ...namespace, ...segments]) path = await childDirectory(path, part)
        return path
      }
      return {
        data,
        async account(scriptId, accountId) {
          if (typeof scriptId !== 'string' || !scriptId || typeof accountId !== 'string' || !accountId) {
            throw new Error('请提供已保存的托管和账号 ID')
          }
          const key = createHash('sha256').update(JSON.stringify([scriptId, accountId])).digest('hex')
          return data('accounts', key)
        },
        async work() { return mkdtemp(join(await data('work'), 'run-')) },
      }
    },
  }
}

export function pluginFiles(ctx: Context, id: string): PluginFiles {
  const files = ctx.get('mas.files') as MasFiles | undefined
  if (!files) throw new Error('当前 Runtime 未提供 mas.files')
  return files.forPlugin(id)
}

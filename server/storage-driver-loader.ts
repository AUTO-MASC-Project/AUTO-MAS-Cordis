import { pathToFileURL } from 'node:url'
import { builtinPackageName } from './builtin-sources.ts'
import type { StorageDriver } from './database.ts'
import { describeRelease, createPluginResolver, type PackageRelease } from './plugin-releases.ts'
import { officialWorkspaceOverrides } from './plugin-workspace.ts'
import { type RemoteBackend, StorageError } from './storage-config.ts'

function checkDriver(module: { driver?: Partial<StorageDriver> }, backend: RemoteBackend): StorageDriver {
  const driver = module.driver
  if (driver?.backend !== backend || typeof driver.connect !== 'function' || typeof driver.generations !== 'function' ||
      typeof driver.lease !== 'function') throw new StorageError('此数据库驱动与当前运行时不兼容')
  return driver as StorageDriver
}

export async function loadStorageDriver(_dataDir: string, backend: RemoteBackend, loaded?: (release: PackageRelease) => void): Promise<StorageDriver> {
  async function fromRelease(release: PackageRelease) {
    const driver = checkDriver(await import(pathToFileURL(release.entry).href), backend)
    loaded?.(release)
    return driver
  }
  const id = `storage-${backend}`
  const override = (await officialWorkspaceOverrides()).get(id)
  if (override) return fromRelease(override.release)
  const [root] = createPluginResolver()(id)
  if (!root) throw new StorageError(`当前 npm 环境未安装数据库驱动 ${builtinPackageName(id)}，请先安装驱动再连接数据库`)
  return fromRelease(describeRelease(root, id))
}

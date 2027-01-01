import { randomUUID } from 'node:crypto'
import type { Context } from 'cordis'
import type { DesktopHost, DesktopNativeAction } from '../desktop-host.ts'
import { ui, type Feature, type FeatureRuntime } from '../features.ts'
import { errorText } from '../logging.ts'
import { Schema } from '../schema.ts'

const Config = Schema.object({
  tray: Schema.boolean().default(true).description('在桌面客户端的系统托盘提供窗口和维护操作。'),
  closeToTray: Schema.boolean().default(true).description('托盘可用时，关闭主窗口会将它隐藏到托盘。'),
  openAtLogin: Schema.boolean().default(false).description('登录系统时启动桌面客户端。适用于已打包的 Windows 和 macOS 客户端。'),
})

const loginLabels = {
  enabled: '已启用',
  disabled: '未启用',
  'requires-approval': '需要在系统设置中允许',
  unsupported: '当前平台或运行方式不可用',
  error: '系统未能应用登录启动设置',
} as const

const trayItems = [
  { id: 'open-data', label: '打开数据文件夹' },
  { id: 'open-terminal', label: '打开终端' },
  { id: 'upgrade-plugins', label: '预检运行环境更新' },
] as const

type MarketUpgrades = {
  previewAll(): Promise<{
    changes: { name: string; before?: string; after?: string }[]
    warnings: string[]
    errors: string[]
  }>
}

async function registerTrayActions(ctx: Context, host: DesktopHost, owner: string, dataDir: string) {
  const { setTrayActions, onTrayAction, performNative } = host
  if (!setTrayActions || !onTrayAction || !performNative) return
  let active = true
  let upgrading = false
  const native = (operation: DesktopNativeAction) => performNative.call(host, owner, operation)
  const message = (title: string, text: string, detail?: string) => native({ kind: 'show-message', title, message: text, detail })
  async function execute(id: string) {
    if (id === 'open-data') return native({ kind: 'open-folder', directory: dataDir })
    if (id === 'open-terminal') return native({ kind: 'open-node-terminal', directory: dataDir })
    if (id !== 'upgrade-plugins' || upgrading) return
    const market = ctx.get('mas.market.upgrades') as MarketUpgrades | undefined
    if (!market) throw new Error('请先启用插件市场')
    upgrading = true
    try {
      const { changes, warnings, errors } = await market.previewAll()
      if (!active) return
      const summary = errors.length ? '预检发现冲突，已保留当前环境。'
        : changes.length ? `发现 ${changes.length} 项变更，请在「插件管理」中预检并确认。`
          : warnings.length ? '部分版本无法确认，请查看详情。' : '未发现可用更新。'
      const detail = [...errors, ...warnings, ...changes.map(({ name, before, after }) =>
        `${name}  ${before ?? '未安装'} → ${after ?? '卸载'}`)]
      await message('运行环境更新预检', summary, detail.join('\n').slice(0, 8000))
    } finally {
      upgrading = false
    }
  }
  const unsubscribe = onTrayAction.call(host, owner, id => {
    if (!active) return
    void execute(id).catch(async error => {
      if (!active) return
      ctx.logger('desktop').warn('托盘操作失败：%s', errorText(error))
      await message('托盘操作失败', error instanceof Error ? error.message : String(error))
    }).catch(error => ctx.logger('desktop').warn('无法显示托盘操作的结果：%s', errorText(error)))
  })
  try {
    await setTrayActions.call(host, owner, trayItems)
  } catch (error) {
    unsubscribe()
    throw error
  }
  return () => { active = false; unsubscribe() }
}

export default function createFeature({ dataDir, desktopHost }: FeatureRuntime): Feature {
  return {
    id: 'desktop', name: '桌面强化', description: '管理桌面客户端的托盘、窗口关闭和登录启动行为。', component: {
      Config, inject: ['mas.ui'], want: ['mas.market.upgrades'], async apply(ctx: Context, config: ReturnType<typeof Config>) {
        const owner = randomUUID()
        if (desktopHost) {
          await ctx.effect(async () => {
            const status = await desktopHost.apply(owner, config)
            let unregister: (() => void) | undefined
            if (status.trayActions) {
              try { unregister = await registerTrayActions(ctx, desktopHost, owner, dataDir) }
              catch (error) { ctx.logger('desktop').warn('无法登记托盘操作：%s', errorText(error)) }
            }
            return async () => {
              unregister?.()
              try { await desktopHost.release(owner) }
              catch (error) { ctx.logger('desktop').warn('无法还原桌面客户端设置：%s', errorText(error)) }
            }
          })
          ctx.on('internal/update', async (next: ReturnType<typeof Config>) => {
            await desktopHost.apply(owner, next)
          })
        }
        ui(ctx).panel(ctx, 'desktop', [
          { type: 'metrics', title: '桌面客户端', query: 'desktop.status' },
        ], {
          'desktop.status': async () => {
            if (!desktopHost) return [{ label: '运行方式', value: '独立 Web 后端', detail: '桌面设置在由 Electron 启动的后端中生效。' }]
            const status = await desktopHost.status()
            return [
              { label: '运行方式', value: `桌面客户端（${status.platform}）` },
              { label: '系统托盘', value: status.tray ? '可用' : status.trayError ? '桌面环境未提供托盘' : '未启用' },
              { label: '关闭窗口', value: status.closeToTray ? '隐藏到托盘' : '关闭窗口' },
              { label: '登录启动', value: loginLabels[status.login] },
            ]
          },
        })
      },
    },
  }
}

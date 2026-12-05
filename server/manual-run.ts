import type { Context } from 'cordis'
import type { DesktopSession } from './desktop-session.ts'
import type { Script } from './execution.ts'
import type { Queue } from './queue-config.ts'
import type { RunScope, Scheduler } from './scheduler.ts'

export function manualScriptQueue(script: Pick<Script, 'id' | 'name'>): Queue {
  return { id: `manual:${script.id}`, name: script.name, items: [{ id: script.id, scriptId: script.id }] }
}

export function startManualRun(ctx: Context, engine: Scheduler, queue: Queue, scope: RunScope, mayStart?: () => boolean) {
  if (engine.pauseState) throw new Error('调度已锁定，请先取消暂停并等待任务收尾')
  const start = () => engine.start(queue, scope, mayStart)
  if (queue.executionTarget !== 'desktop-session') return start()
  if (mayStart?.() === false) throw new Error('当前账号没有立即运行此托管的权限')
  const session = ctx.get('mas.desktop-session') as DesktopSession | undefined
  if (!session) throw new Error('请先启用 Windows 桌面分身插件')
  return session.startAfterConnect(queue.id, start)
}

# 数据、文件与网络

保存数据、读写文件、访问互联网都有现成的服务。它们处理好了备份、代理和清理，不要绕过。

## 数据库

```ts
import { definePlugin } from '@auto-mas/plugin-sdk/server/features'
import { Schema } from '@auto-mas/plugin-sdk/server/schema'
import type { MasDatabase } from '@auto-mas/plugin-sdk/server/database'

const Note = Schema.object({
  id: Schema.string().required(),
  text: Schema.string().required(),
})

declare module '@auto-mas/plugin-sdk/server/database' {
  interface MasTables { 'example.notes': Schemastery.TypeT<typeof Note> }
}

export default definePlugin({
  name: 'auto-mas-plugin-example',
  inject: ['mas.database'],
  async apply(ctx) {
    const db = ctx.get('mas.database') as MasDatabase
    const unregister = await db.registerModel('example.notes', { label: '笔记', schema: Note, version: 1 })
    ctx.effect(() => unregister)

    await db.put('example.notes', { id: 'first', text: '你好' })
    const notes = await db.list('example.notes')
    ctx.logger('example').info('共有 %d 条笔记', notes.length)
  },
})
```

- 集合名以插件名开头，避免冲突。
- 不要假定是 SQLite，用户可能换成 MySQL、PostgreSQL 或 MongoDB。
- 发请求、发通知这类动作放在事务提交之后。

事务、引用和版本升级见[数据库](./reference/database)。

## 文件

```ts
import { pluginFiles } from '@auto-mas/plugin-sdk/server/files'

const files = pluginFiles(ctx, 'auto-mas-plugin-example') // 需要 inject: ['mas.files']
const cache = await files.data('cache') // 长期保存
const work = await files.work()         // 一次性目录，用完自己删除
```

| 方法 | 用途 |
| --- | --- |
| `data(...目录)` | 长期保存的文件，升级后仍在 |
| `account(托管, 账号)` | 某个账号专用的文件 |
| `work()` | 一次运行的临时文件，在 `finally` 里删除 |

## 网络

```ts
import { network } from '@auto-mas/plugin-sdk/server/network'

const net = network(ctx) // 需要 inject: ['mas.network']
const response = await net.fetch('https://example.com/data.json', {
  signal: AbortSignal.timeout(15_000),
})
```

用法和 `fetch` 一样。用户设置的代理会自动生效，插件停用时未完成的请求会中止。

- 一定要设置超时，服务不会替你设。
- 不要自己增加代理设置。
- 访问本机程序不受这个限制。

见[网络访问契约](./contracts/network)。

## 日志

```ts
import { errorText } from '@auto-mas/plugin-sdk/server/logging'

const logger = ctx.logger('example')
logger.info('加载了 %d 个配置', count)
logger.warn('同步失败，10 分钟后重试：%s', errorText(error))
```

日志显示在终端和「系统日志」。按影响选等级：

| 等级 | 用途 |
| --- | --- |
| `error` | 操作失败，需要用户处理 |
| `warn` | 出了问题，但已经降级或会重试 |
| `info` | 用户关心的关键节点 |
| `debug` | 排查问题才需要的细节，终端默认不显示 |

常见的凭据会被遮盖，但认不出所有写法，不要把密码写进日志。专项适配用 `options.logger`，见[日志契约](./contracts/logging)。

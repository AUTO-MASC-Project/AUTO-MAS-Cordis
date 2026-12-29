# 数据库

## 数据库存储

默认使用 SQLite，数据保存在数据目录下的 `mas.db`。其他后端由可选的数据库驱动插件提供，驱动包自带客户端依赖。MongoDB 需要支持事务的副本集或分片集群。

切换时，在 `MAS_DATA_DIR/storage.yml` 选择目标连接，然后重启 Runtime。例如：

```yaml
target: server-pg
profiles:
  server-pg:
    backend: postgres
    options:
      host: 127.0.0.1
      port: 5432
      database: cordis
      user: cordis
      passwordEnv: CORDIS_PG_PASSWORD
      namespace: instance-a
```

MySQL 使用相同的连接字段，默认端口为 3306。MySQL 和 PostgreSQL 支持 `ssl: true`，也可使用 `userEnv` 引用用户名。MongoDB 使用 `backend: mongodb`，连接参数为 `uriEnv`、`database` 和可选的 `namespace`。每个后端进程需要能读取配置引用的环境变量。切回本地时使用 `target: sqlite`。

- 迁移进行中、失败或等待覆盖确认时，「全局设置 → 服务与访问 → 数据库与迁移」显示当前后端、目标和迁移结果。数据库正常连接时不显示。
- 目标命名空间已有 MASuzuran 数据时，把该页面显示的覆盖确认值填入顶层 `confirmOverwrite` 后重启。MASuzuran 会在目标内建立新的数据版本。源数据与目标旧版本会保留，重复切换应重新核对确认值。
- 恢复旧数据时，把 `target` 设为保留版本所在的配置，在顶层设置 `restoreGeneration: <版本 ID>` 后重启。使用「数据库与迁移」或启动日志提供的确认值再重启一次。恢复会把指定旧版本复制到一个新版本，当前数据仍保留。完成后可删除 `restoreGeneration` 和 `confirmOverwrite`。历次切换保留的版本信息在 `storage-snapshots/`。
- 迁移按集合校验记录数量和 SHA-256 摘要，再提交本地的 `storage-state.json`。目标连接或校验失败时，Runtime 继续使用上次成功的数据库。已生效的数据库无法连接时，Runtime 会报告启动失败。切回 SQLite 时，新数据版本存放于同一数据目录。
- 数据目录中的加密密钥和数据库状态文件应和数据库一起备份。保持源、目标配置引用的环境变量可用，直到迁移完成。

插件注入 `mas.database`，用同一组异步方法访问任何后端。模型描述记录的形状和关系，数据库负责增删改查、校验和引用完整性，插件不需要知道底层是哪种数据库。集合名用插件标识作前缀，记录含字符串 `id`，其余字段是可序列化的 JSON 值。

```ts
import type { MasDatabase } from '@auto-mas/plugin-sdk/server/database'
import { Schema } from '@auto-mas/plugin-sdk/server/schema'

const Reminder = Schema.object({
  id: Schema.string().required(),
  queueId: Schema.string().required(),
  at: Schema.string().required(),
  pending: Schema.boolean().default(true),
})

// 声明集合的记录类型，之后 get/list/put 都按它检查集合名、字段名和值的类型。
declare module '@auto-mas/plugin-sdk/server/database' {
  interface MasTables { 'example.reminders': Schemastery.TypeT<typeof Reminder> }
}

export default {
  inject: ['mas.database'],
  async apply(ctx) {
    const db = ctx.get('mas.database') as MasDatabase
    const unregister = await db.registerModel('example.reminders', {
      label: '提醒',
      schema: Reminder,
      version: 2,
      migrations: { 2: async tx => { await tx.update('example.reminders', {}, { pending: true }) } },
      references: [{ path: 'queueId', target: 'queues', onDelete: 'cascade' }],
    })
    ctx.effect(() => unregister)

    const due = await db.list('example.reminders', { where: { pending: true }, orderBy: { at: 'asc' }, limit: 20 })
  },
}
```

- **读写**：服务提供 `get`、`list`、`put`、`update`、`remove` 和 `transaction`。查询支持顶层字段的条件（等值、`in`、`contains`、`gt`/`gte`/`lt`/`lte`）、排序、字段投影、偏移和条数限制，`fields` 投影后返回类型只含所选字段。SQLite 后端把条件交给数据库执行，其他后端在宿主过滤，结果相同。
- **事务**：事务内用传入的 `tx` 读写。提交时检查读过的数据，遇到并发修改会整笔失败，可重新执行。按 ID 读取只核对这条记录；带 `where` 的 `list` 只核对符合条件的记录（包括新出现的）；不带条件的 `list` 核对整张表，表内任何一条变动都会失败，所以事务里能按条件读就按条件读。外部调用等副作用放在提交之后。
- **模型**：`registerModel` 的 `schema`（schemastery）在每次写入时校验并补全默认值，未声明的字段原样保留。`version` 从 1 开始，提升版本时 `migrations[n]` 在注册事务里把数据从 n - 1 升到 n。不允许回退到更低版本。`label` 用于错误提示里的业务名称。注册返回的函数只撤销内存中的校验，持久化的引用规则继续有效。
- **类型**：通过模块扩充 `MasTables` 声明集合的记录类型，`MasExtensions` 声明扩展值的类型。推荐用 `Schemastery.TypeT<typeof schema>` 从 schema 推导，类型和运行时校验只写一份。
- **扩展其他模型**：`db.extend('queues', 'example', schema)` 让插件把自己的值存在记录的 `extensions.example` 下，写入时用该 schema 校验。插件未加载时，它的扩展值原样保留，不同插件之间不会冲突。
- **共享结构**：公共字段用 `Schema.intersect([Base, Own])` 组合；同一集合的多种子类型用带区分字段（如 `kind`）的 `Schema.union`，TypeScript 按区分字段收窄类型。
- **同步读取**：`await db.mirror(collection)` 返回内存中的只读镜像，`get`、`list`、`has` 都是同步的，写入的 Promise 完成前镜像已经更新。只用于配置类的小集合，插件停止时调用 `dispose()`。`db.subscribe(listener)` 接收每次提交的全部变更，包括引用规则连带修改的记录。

### 引用与删除策略

保存其他集合记录 ID 的模型在 `references` 中声明引用。声明随模型持久化，插件停用和服务重启后仍然有效。

| 路径写法 | 含义 |
| --- | --- |
| `planId` | 单个 ID |
| `scriptIds[]` | ID 数组 |
| `items[].scriptId` | 对象数组中的字段 |
| `program.**.scriptId` | `program` 下任意深度名为 `scriptId` 的字符串，用于工作流这类嵌套文档 |

`fallbackPath` 在主字段缺失或为 `null` 时使用，便于读取旧形状的记录。`onDelete` 决定目标被删除时怎么处理：

- `restrict`（默认）：仍被引用时拒绝删除，抛出 `MAS_STORAGE_REFERENCE` 错误，消息形如「计划「日常」仍被托管「官服」引用」，`conflicts` 列出来源集合、记录 ID、字段位置和目标 ID。
- `cascade`：同时删除引用它的记录，并继续处理被连带删除的记录。
- `detach`：只解除引用。标量字段被删除，`clear` 中的字段一并删除；数组去掉对应的项。嵌套路径不能使用。

写入时引用的 ID 必须存在，同一事务中可以先解除引用再删除目标。规则在数据库进程中于提交时执行，反向索引让删除不必扫描整个来源集合。宿主核心集合的规则见 `server/core-models.ts`：删除托管会删除它的账号，并解除用户授权里的对应项；删除模拟器或游戏会解除托管和账号上的关联；仍被队列、工作流或计划使用的对象拒绝删除。

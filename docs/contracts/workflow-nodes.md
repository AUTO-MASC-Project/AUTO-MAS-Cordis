# 工作流节点契约

> 所属契约体系见 [README.md](README.md)。节点字段的模型要和 [声明式界面契约](ui.md) 对齐。

写给想让自己的插件出现在工作流工具箱里的开发者。插件可以贡献三样东西，按需取用。**一个都不贡献也不影响插件本身**，工作流插件停用时这些贡献只是暂时不可见。

工作流的引擎、编辑器和自定义节点同属一个插件（`workflow`），组成见第 7 节。

| 能力 | 插件做什么 | 宿主做什么 | 入口 |
| --- | --- | --- | --- |
| 节点 | 描述一块积木，并在轮到它时执行 | 生成积木外观，求值输入，计时、记步骤、存输出 | `registerNode` |
| 触发器 | 描述一块开始积木，并在事件发生时通知 | 工作流启用时开始监听，触发时起一次运行，也可用作「等待事件」 | `registerTrigger` |
| 开放方法 | 在注册查询或动作时加一项声明 | 把这个操作生成一块积木，以管理员身份调用原处理函数 | `scope(…, { workflow })` |

类型来自 `@auto-mas/plugin-sdk/server/workflow`：`WorkflowNodeSpec`、`WorkflowNodeVariant`、`WorkflowTriggerSpec`、`WorkflowScriptResult`、`workflowNodes`。注册表的实现在 `server/workflow-nodes.ts`。

## 1. 接入

注册表是工作流插件提供的服务 `mas.workflow-nodes`。不要把它写进 `inject`，写成可选依赖（见 [dependencies.md](dependencies.md)）：

```ts
import { definePlugin } from '@auto-mas/plugin-sdk/server/features'
import { workflowNodes } from '@auto-mas/plugin-sdk/server/workflow'

export default definePlugin({
  want: {
    'mas.workflow-nodes': ctx => {
      ctx.effect(() => workflowNodes(ctx).registerNode(spec))
    },
  },
  apply() {},
})
```

- `registerNode` 和 `registerTrigger` 返回注销函数，交给 `scope.effect` 即可。
- 工作流插件停用时作用域收起，节点消失。贡献方停用时自动注销。两边互不连坐。
- 「插件管理」按 `want` 显示「可选依赖」。
- 旧宿主没有这个服务，作用域不会进入。从 SDK 取类型时用 `import type`，取 `workflowNodes` 的插件把 Runtime 下限设为首次提供它的版本。

## 2. 节点

```ts
type WorkflowNodeSpec = {
  id: string                    // "<插件 ID>:<名称>"，如 'notification-center:send'
  name: string                  // 积木上的文字
  category: string              // 工具箱分组
  description?: string          // 积木提示
  fields?: Schema               // 积木上的静态配置
  input?: { label: string }     // 一个 JSON 值插槽
  inputs?: { key: string; label: string }[]   // 多个具名插槽，可与 input 并用
  variants?: {                  // 积木上的一个下拉，每个选项带自己的一组字段
    key: string                 // 选中的值写进 config 的这个键
    label: string
    list(): { value: string; label: string; fields?: Schema }[]
  }
  output?: { label: string }    // 声明后积木提供「输出存入变量」
  timeoutMs?: number            // 默认 60 秒
  run(args: {
    config: unknown             // 已按 fields 和所选选项的 fields 校验并补齐默认值
    input: unknown              // 没有接入值时是 undefined
    inputs: Record<string, unknown>   // 具名插槽的值，没有接入的键不出现
    signal: AbortSignal         // 超时、停止运行、宿主退出时中止
    log(line: string): void     // 写入这一步的日志
    context: { workflowId: string; runId: string; threadId: string }
  }): Promise<{ output?: unknown; error?: string } | void>
}
```

规则：

- **只有成功和失败**：返回即成功，抛错即失败，错误消息会进入步骤记录。分支由「如果」和「尝试」积木表达，节点不声明端口。
- **没做成但不打断**：返回值里带 `error` 时，这一步在运行记录里记为失败并显示这条错误，但线程照常往下走，`output` 照常存入变量，这次运行也不因此算失败。用于「这件事没做，但不该让后面的积木停下」的情况，比如通知被设置拦下。真正的故障仍然抛错。
- **纯声明**：编辑器根据描述生成积木，贡献方不写前端代码。`fields` 只渲染顶层的字符串、数字、布尔和常量联合字段，其余字段取默认值。
- **选项**：`variants.list()` 在编辑器取工具箱时和每次执行前调用，返回当前可选的项。选项增减后调用 `workflowNodes(scope).refresh()`，编辑器随之更新。`config` 只保留节点自己的字段和所选选项的字段，其他选项的字段不会混进来。已保存的选项不再提供时，保存会被拒绝，运行记为 `blocked`，不会改发到别处。
- **标识**：`id` 的冒号前后各 1 到 64 个字符，可用字母、数字、下划线、点和连字符。重复注册会抛错。
- **响应中止**：`signal` 中止后宿主不再等待结果，`run` 应尽快结束。
- **限制**：输出不超过 64 KiB，每步日志只保留最后 200 行，更早的被丢弃。不要在配置、输出和日志里放凭据。
- **对外发送**：经 `mas.notifications` 等宿主服务，不要自己直连。
- **信任边界**：`run` 在宿主进程内执行，仅限官方插件和用户明确信任的插件。需要隔离的计算请写成 Node.js 托管，它在子进程里运行。自定义节点（第 6 节）也在宿主进程内执行，但只有计算积木，碰不到进程、文件和网络。

示例（通知中心的「发送通知」）。渠道是一个下拉，声明了非凭据接收方的渠道各带一个目标字段：

```ts
const registry = workflowNodes(scope)
const host = hostNotices(service)                              // the host's own emitter, not part of the SDK
scope.effect(() => service.watch(() => registry.refresh()))   // 渠道启停时更新下拉
scope.effect(() => registry.registerNode({
  id: 'notification-center:send', name: '发送通知', category: '通知',
  variants: { key: 'channel', label: '渠道', list: () => service.channels().map(channel => ({
    value: channel.id, label: channel.label,
    fields: channel.recipient && !channel.recipient.secret
      ? Schema.object({ target: Schema.string().default('').description(channel.recipient.label) }) : undefined,
  })) },
  fields: Schema.object({ level: Schema.union([Schema.const('info').description('信息'), …]).default('info').description('级别') }),
  inputs: [{ key: 'title', label: '标题' }, { key: 'text', label: '正文' }],
  output: { label: '是否送达' },
  async run({ config, inputs, context }) {
    const { channel, target, level } = config as { channel: string; target?: string; level: WorkflowNoticeLevel }
    if (!registry.allowsNotice(level)) return { output: false, error: '工作流设置不允许发送这个级别的通知' }
    const outcome = await host.sendTo(channel, notice(inputs, context, level), target || undefined)
    return { output: outcome !== 'skipped' }
  },
}))
```

### 通知级别

工作流发出的通知不受推送规则影响，所以由工作流插件自己把关：

- **积木声明级别**：「发送通知」积木上有「级别」下拉，可选信息、成功、警告、错误，默认信息。它成为这条通知的 `level`，收件箱和渠道据此显示。
- **用户决定发不发**：工作流插件的配置项「允许工作流发送的通知」（`notices`）有四档：全部级别（默认）、警告和错误、仅错误、不允许。改动保存后对之后执行的积木生效。
- **不放行时**：「是否送达」为假，这一步在运行记录里记为失败并写明原因，后面的积木照常执行。通知不发往渠道，也不进收件箱。
- **其他会对外发送的节点**同样先问 `workflowNodes(scope).allowsNotice(level)`。级别类型是 `WorkflowNoticeLevel`，与通知契约的 `NoticeLevel` 取值相同。

### 通知渠道的收件目标

通知渠道在注册时用 `recipient` 说明自己能接收的目标（[notifications.md](notifications.md) §2.8），「发送通知」积木据此显示目标字段：

```ts
notifications.register(ctx, {
  id: 'notification-smtp', label: 'SMTP 邮件通知', capabilities: { format: 'text', images: true, texts: true },
  recipient: { label: '收件邮箱', placeholder: '留空发给渠道配置的收件人', pattern: '[^\\s@,;]+@[^\\s@,;]+', patternHint: '形如 name@example.com' },
  async send(message, { signal, recipient }) { … },
})
```

- 没有 `recipient`，或接收方是凭据（`secret: true`，如 Server 酱 SendKey）的渠道，在积木上只有渠道名，不出现目标字段。
- 目标留空时 `send` 收不到 `recipient`，渠道发给自己配置的默认目标。
- 积木只经所选的一个渠道发送，不受推送规则影响，在收件箱里记为 `direct` 投递。
- 官方渠道的目标：SMTP 是收件邮箱，QQ 机器人是群 OpenID（单聊写成 `user:用户 OpenID`），Satori 是频道 ID，Webhook 是目标名称。

## 3. 触发器

```ts
type WorkflowTriggerSpec = {
  id: string
  name: string
  category: string
  description?: string
  fields?: Schema
  /** 开始监听。返回的函数被调用之前，fire 可以调用任意多次。 */
  arm(config: unknown, fire: (payload?: unknown) => void): () => void
}
```

规则：

- **何时监听**：工作流启用并保存后调用 `arm`，停用、删除、改动或宿主退出时调用返回的函数。贡献方注销时宿主会重新装配全部触发器。
- **载荷**：`fire` 的参数成为这次运行的触发载荷，线程里用「触发载荷」积木读取，不超过 64 KiB。
- **同一事件**：同一次 `fire` 命中同一工作流的多块开始积木时，它们进入同一次运行。
- **重复触发**：运行尚未结束时再次触发，按工作流的设置跳过并记录，或排队（最多 20 个）。
- **等待事件**：同一个触发器也可用于「等待事件」积木。时限以分钟计，填 0 表示一直等。等待期间工作流不占用设备。
- **立即返回**：`arm` 只登记监听，不做耗时工作。它抛出的错误写入宿主日志，该开始积木不生效。

## 4. 开放方法

插件在界面注册表里登记的查询和动作，在操作说明（[能力清单](capabilities.md) §2.3）里写上 `workflow: true` 就能被工作流调用。没有写的操作工作流调不到。

```ts
ui(ctx).scope(ctx, page, { 'history.list': listHistory }, { 'history.clear': clearHistory }, {
  level: 3,
  operations: {
    'history.list': {
      workflow: true,
      name: '查询运行历史',             // 积木上的文字
      category: '宿主数据',             // 工具箱分组，默认「插件方法」
      description: '列出运行记录的摘要，最新的在前。',
      params: Schema.object({ id: Schema.string().default('').description('运行 ID，留空列出全部') }),
      output: '运行记录列表',           // 「存入变量」前的文字，默认「返回值」
    },
  },
})
```

规则：

- **只能开放自己的操作**：声明的键必须是同一次 `scope` 调用里登记的查询或动作，否则注册时报错。
- **积木**：节点标识是 `method:<操作 ID>`。`params` 画成积木上的字段，另有一个「参数」插槽，接入的对象覆盖同名字段，用来传变量。留空的文本字段不传给处理函数。
- **身份**：以管理员身份调用，处理函数拿到的 `actor` 是 `{ role: 'admin', level: 5 }`。只有管理员能编辑工作流。
- **结果**：返回值成为节点输出，`undefined` 记为空。列表超过 64 KiB 时只保留前面的项并在步骤日志里说明，其他类型超限时这一步失败。
- **生命周期**：作用域收起时节点消失，重新登记后恢复，行为同第 5 节。
- **谨慎开放**：返回凭据的查询、改动登录和权限的动作不要开放。会重新加载工作流插件的动作会打断调用它的那次运行。
- 类型是 `OperationSpec`，在 `server/operations.ts`。同一份说明也供 MCP 使用。

宿主已开放的操作（分组「宿主数据」）：查询和清理运行历史，读取一次运行及其日志和步骤，停止运行，列出托管和账号，启停托管和账号，列出、启动和停止队列。

### 宿主的记录和插件配置

工作流插件自带六个节点，同在「宿主数据」分组，实现在 `server/workflow-host-nodes.ts`：

| 节点 | 作用 |
| --- | --- |
| 读取集合 `host:db-list` | 列出一个集合的记录。积木上可填「字段等于值」，「条件」插槽接 `{ 字段: 值 }`，值也可以写成 `{ contains: "…" }`、`{ gt: 1 }` 等比较 |
| 读取记录 `host:db-get` | 按 ID 读一条，不存在时为空 |
| 写入记录 `host:db-put` | 整条替换同 ID 的记录 |
| 删除记录 `host:db-remove` | 按 ID 删除 |
| 读取配置项 `host:config-get` | 读一个插件的配置，路径用点分隔，未保存过的项读到默认值 |
| 修改配置项 `host:config-set` | 改一个配置项并让插件按新配置重新加载 |

凭据的处理：

- **读出时打码**：适配器声明为密码的字段、宿主的账号通知密钥，以及键名像凭据的字段（`password`、`token`、`secret`、`apiKey`、`cookie` 等），不论嵌套多深都读成 `••••••`。
- **写入时保留原值**：凭据字段始终取库里已有的值。把读出的记录改一改再写回不会破坏凭据，工作流也不能借写入设置或改掉凭据。
- **不能按凭据筛选**：条件里出现凭据字段时这一步失败。
- **不开放的集合**：登录与会话（`auth`、`auth-*`）、插件登记与插件配置（`plugins`、`plugin-*`、`external-plugins`）、`webui`、`initialization`、`$models`，以及名字里带 `session`、`token`、`credential`、`secret`、`password` 的集合，读写都被拒绝。
- **插件配置**：凭据字段读不到，路径里含凭据字段时不能修改。工作流插件自己的配置不能由工作流修改。

写入记录直接落库，不经过对应插件的校验，也不会刷新已经载入内存的托管、账号和队列。常规的启停请用上面开放的操作。

## 5. 缺失时的行为

贡献方停用或卸载后：

- 节点和触发器从 `workflows.sources` 消失，工具箱里不再出现。已有工作流里的积木保留原样并提示不可用。
- 含这些积木的工作流不能保存或启用。
- 已保存的定义被触发时，这次运行记为 `blocked`，错误里写明缺少的节点，不执行任何步骤。
- 贡献方重新启用后无需其他操作即可恢复。

## 6. 工作流和自定义节点

工作流插件有两个工作区，写的是两种东西。两者都用积木搭，都由工作流引擎在宿主进程里解释执行，但不是一回事：

| | 工作流 | 自定义节点 |
| --- | --- | --- |
| 是什么 | 一段程序：每块开始积木带出一个线程，线程之间并行 | 一个函数：收到一个输入值，返回一个输出值 |
| 怎么执行 | 逐块解释，可以等待，重启后接着跑 | 被调用时一次算完，中途不等待、不落盘 |
| 能用什么 | 运行托管、等待、触发、变量、插件贡献的节点和开放方法 | 只有计算：运算、分支、读输入、返回结果、写日志、以错误结束。碰不到托管、通知和宿主数据 |
| 版本 | 保存即生效，运行中的那次继续用它开始时的定义 | 草稿和发布版本分开，调用处固定到一个发布版本 |

两者的关联只有一条，方向也只有一个：

- 工作流用「调用节点」积木调用一个已发布的自定义节点，并用「节点输出」积木按键读取结果。节点发布时可以声明输入字段和输出字段（键、类型、标签），调用积木按声明给出具名插槽。
- 自定义节点不能调用工作流，也不能调用别的节点。
- 自定义节点不走第 1 节的注册表。

### 调用节点怎么执行

- 发布时把画布编译成一段节点程序，和版本号一起存进发布记录。调用时引擎读出这段程序重新校验，然后直接解释，不生成文件，不起子进程，也不算一次托管运行。
- 不依赖别的插件。只要有已发布的节点，「调用节点」积木就出现在工具箱里。
- 这一步在运行详情里照常是一条步骤记录：有输入、输出和日志。日志同样只保留最后 200 行。
- 节点「以错误结束」、条件不是布尔值、对非数字做算术这类错误，都让这一步失败。它是一次函数调用：失败会让线程失败，除非外面有「尝试」积木接住。
- 没有「返回结果」就走到末尾时，输出为空值。
- 节点程序没有循环，积木不超过 300 块，所以一次调用的开销有上限，不另设超时。输出同样不超过 64 KiB。
- 节点工作区的「试运行」用同一个解释器：填一个 JSON 输入，直接看到输出、日志或错误，不需要先发布。

## 7. 工作流插件的组成

工作流是一个插件（ID `workflow`，宿主核心插件，默认启用）。原来分在调度中心和 Blockly 插件里的部分都归它，调度中心只管一次性任务和队列。

| 部分 | 内容 | 实现 |
| --- | --- | --- |
| 引擎 | 保存、触发、解释执行，服务 `mas.workflow` | `server/workflow-engine.ts`、`workflow-model.ts` |
| 节点注册表 | 第 1 到 5 节，服务 `mas.workflow-nodes` | `server/workflow-nodes.ts`、`workflow-host-nodes.ts` |
| 编辑器 | 工作流工作区，把画布编译成程序 | `server/workflow-compiler.ts`、`workflow-toolbox.ts`、`web/plugin-pages/WorkflowEditorPage.vue` |
| 自定义节点 | 节点工作区，草稿、试运行、发布，以及节点程序的解释器 | `server/blockly.ts`、`blockly-compiler.ts`、`web/plugin-pages/WorkflowNodesPage.vue` |
| 页面与接口 | 下表 | `server/workflow-pages.ts`、`server/builtin-plugins/workflow.ts` |

页面都在 `/workflows` 下，没有单独的 Blockly 入口：

| 地址 | 页面 |
| --- | --- |
| `/workflows` | 工作流列表和运行记录，在导航里 |
| `/workflows/runs/<运行 ID>` | 一次运行的步骤、变量和日志 |
| `/workflows/edit/<工作流 ID>`、`/workflows/edit/new` | 工作流工作区 |
| `/workflows/nodes` | 节点工作区 |

查询和动作统一用 `workflows.` 前缀：

| 操作 | 作用 |
| --- | --- |
| `workflows.list`、`workflows.get`、`workflows.sources`、`workflows.runs`、`workflows.run` | 读取工作流、工具箱来源和运行记录 |
| `workflows.save`、`workflows.enable`、`workflows.remove`、`workflows.start`、`workflows.stop`、`workflows.retry`、`workflows.confirm` | 按程序保存，启停、删除、运行和处理运行 |
| `workflows.toolbox` | 列出一个工作区的积木，`kind` 为 `workflow` 或 `node` |
| `workflows.workspace.compile`、`workflows.workspace.save` | 把画布编译成程序，或编译后连同画布一起保存 |
| `workflows.nodes.list`、`workflows.nodes.get`、`workflows.nodes.published` | 读取节点草稿、列出已发布版本 |
| `workflows.nodes.preview` | 传 `workspace` 和可选的 `input`，编译画布并试运行，返回 `{ program, output, logs, error? }`。节点自己报的错放在 `error` 里；画布编译不过则整个请求失败 |
| `workflows.nodes.save`、`workflows.nodes.publish` | 保存草稿、发布一个版本 |

工作流插件停用时，工作流不运行也不能查看，数据原样保留，重新启用后恢复。

## 兼容性

- 契约里的字段除 `id`、`name`、`category`、`run`（或 `arm`）外全部可选。
- 工作流程序模型的版本是 `revision: 1`。旧的节点图工作流不迁移，宿主忽略旧格式的记录。
- Blockly 插件（ID `blockly`）已并入工作流插件，不再是官方插件。`/blockly`、`/scheduler/workflows` 两组地址和 `blockly.` 前缀的查询、动作都已删除，没有别名。工作流、节点草稿和已发布节点的数据沿用原来的集合，不需要迁移。
- 已保存的「发送通知」积木没有级别，按信息处理。
- 自定义节点改为由工作流引擎解释执行。`mas.published-nodes` 服务已删除，Node.js 模块专项只剩「运行本机模块」这一件事，不再参与自定义节点。`workflows.nodes.preview` 不再返回 Node.js 源码。已发布的节点版本和调用它们的工作流不需要改动：发布记录里本来就存着节点程序，原样可用。数据目录里以前生成的 `blockly-artifacts/` 不再使用，可以删除。
- 调用这些接口的外部插件要同步改名后才可用。

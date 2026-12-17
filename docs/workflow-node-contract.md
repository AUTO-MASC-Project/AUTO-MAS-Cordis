# 工作流节点契约

写给想让自己的插件出现在工作流工具箱里的开发者。插件可以贡献三样东西，按需取用。**一个都不贡献也不影响插件本身**，调度中心停用时这些贡献只是暂时不可见。

| 能力 | 插件做什么 | 宿主做什么 | 入口 |
| --- | --- | --- | --- |
| 节点 | 描述一块积木，并在轮到它时执行 | 生成积木外观，求值输入，计时、记步骤、存输出 | `registerNode` |
| 触发器 | 描述一块开始积木，并在事件发生时通知 | 工作流启用时开始监听，触发时起一次运行，也可用作「等待事件」 | `registerTrigger` |
| 开放方法 | 在注册查询或动作时加一项声明 | 把这个操作生成一块积木，以管理员身份调用原处理函数 | `scope(…, { workflow })` |

类型来自 `@auto-mas/plugin-sdk/server/workflow`（SDK 0.1.3 起）：`WorkflowNodeSpec`、`WorkflowNodeVariant`、`WorkflowTriggerSpec`、`WorkflowScriptResult`、`workflowNodes`。注册表的实现在 `server/workflow-nodes.ts`。

## 1. 接入

注册表是调度中心提供的服务 `mas.workflow-nodes`。不要把它写进 `inject`，用可选作用域注册：

```ts
import { workflowNodes } from '@auto-mas/plugin-sdk/server/workflow'

ctx.inject(['mas.workflow-nodes'], scope => {
  scope.effect(() => workflowNodes(scope).registerNode(spec))
})
```

- `registerNode` 和 `registerTrigger` 返回注销函数，交给 `scope.effect` 即可。
- 调度中心停用时作用域收起，节点消失。贡献方停用时自动注销。两边互不连坐。
- 插件清单的 `optionalServices: ['mas.workflow-nodes']` 只用于在插件中心显示「可选关联」，不参与装配。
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
  }): Promise<{ output?: unknown } | void>
}
```

规则：

- **只有成功和失败**：返回即成功，抛错即失败，错误消息会进入步骤记录。分支由「如果」和「尝试」积木表达，节点不声明端口。
- **纯声明**：编辑器根据描述生成积木，贡献方不写前端代码。`fields` 只渲染顶层的字符串、数字、布尔和常量联合字段，其余字段取默认值。
- **选项**：`variants.list()` 在编辑器取工具箱时和每次执行前调用，返回当前可选的项。选项增减后调用 `workflowNodes(scope).refresh()`，编辑器随之更新。`config` 只保留节点自己的字段和所选选项的字段，其他选项的字段不会混进来。已保存的选项不再提供时，保存会被拒绝，运行记为 `blocked`，不会改发到别处。
- **标识**：`id` 的冒号前后各 1 到 64 个字符，可用字母、数字、下划线、点和连字符。重复注册会抛错。
- **响应中止**：`signal` 中止后宿主不再等待结果，`run` 应尽快结束。
- **限制**：输出不超过 64 KiB，每步日志保留最后 200 行。不要在配置、输出和日志里放凭据。
- **对外发送**：经 `mas.notifications` 等宿主服务，不要自己直连。
- **信任边界**：`run` 在宿主进程内执行，仅限官方插件和用户明确信任的插件。需要隔离的计算请发布成 Blockly 节点或 Node.js 托管，它们在子进程里运行。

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
  inputs: [{ key: 'title', label: '标题' }, { key: 'text', label: '正文' }],
  output: { label: '是否送达' },
  async run({ config, inputs, context }) {
    const { channel, target } = config as { channel: string; target?: string }
    const outcome = await host.sendTo(channel, notice(inputs, context), target || undefined)
    return { output: outcome !== 'skipped' }
  },
}))
```

### 通知渠道的收件目标

通知渠道在注册时用 `recipient` 说明自己能接收的目标（docs/contracts/notifications.md §2.8），「发送通知」积木据此显示目标字段：

```ts
notifications.register(ctx, {
  id: 'notification-smtp', label: 'SMTP 邮件通知', capabilities: { format: 'text', images: true },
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

插件在界面注册表里登记的查询和动作，加一项声明就能被工作流调用。没有声明的操作工作流调不到。

```ts
ui(ctx).scope(ctx, page, { 'history.list': listHistory }, { 'history.clear': clearHistory }, {
  capability: 'workspace.manage',
  workflow: {
    'history.list': {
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
- **谨慎开放**：返回凭据的查询、改动登录和权限的动作不要开放。会重新加载调度中心的动作会打断调用它的那次运行。
- 类型 `WorkflowMethod` 在 `server/ui.ts`。旧宿主忽略 `workflow` 声明。

宿主已开放的操作（分组「宿主数据」）：查询和清理运行历史，读取一次运行及其日志和步骤，停止运行，列出托管和账号，启停托管和账号，列出、启动和停止队列。

### 宿主的记录和插件配置

调度中心自带六个节点，同在「宿主数据」分组，实现在 `server/workflow-host-nodes.ts`：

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
- **插件配置**：凭据字段读不到，路径里含凭据字段时不能修改。调度中心自己的配置不能由工作流修改。

写入记录直接落库，不经过对应插件的校验，也不会刷新已经载入内存的托管、账号和队列。常规的启停请用上面开放的操作。

## 5. 缺失时的行为

贡献方停用或卸载后：

- 节点和触发器从 `workflows.sources` 消失，工具箱里不再出现。已有工作流里的积木保留原样并提示不可用。
- 含这些积木的工作流不能保存或启用。
- 已保存的定义被触发时，这次运行记为 `blocked`，错误里写明缺少的节点，不执行任何步骤。
- 贡献方重新启用后无需其他操作即可恢复。

## 6. 已发布的 Blockly 节点

Blockly 插件发布的节点不走本注册表，继续由 `mas.published-nodes` 服务提供，在工具箱里显示为「调用节点」积木，并固定到选定的发布版本。发布时可以声明输入字段和输出字段（键、类型、标签）：调用积木按声明给出具名插槽，输出字段可用「节点输出」积木按键读取。

## 兼容性

- 契约里的字段除 `id`、`name`、`category`、`run`（或 `arm`）外全部可选。`inputs`、`variants`、`refresh()` 和开放方法随「发送通知」改版一起提供，旧宿主忽略这些声明：依赖它们的节点在旧宿主上请先判断 `typeof registry.refresh === 'function'`。
- 工作流程序模型的版本是 `revision: 1`。旧的节点图工作流不迁移，宿主忽略旧格式的记录。
- 插件仓依赖 `@auto-mas/plugin-sdk` 的 `~0.1.0`。`server/workflow` 入口自 0.1.3 起提供。

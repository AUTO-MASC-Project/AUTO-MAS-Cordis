# 工作流节点契约

写给想让自己的插件出现在工作流工具箱里的开发者。插件可以贡献两样东西，按需取用。**一个都不贡献也不影响插件本身**，调度中心停用时这些贡献只是暂时不可见。

| 能力 | 插件做什么 | 宿主做什么 | 入口 |
| --- | --- | --- | --- |
| 节点 | 描述一块积木，并在轮到它时执行 | 生成积木外观，求值输入，计时、记步骤、存输出 | `registerNode` |
| 触发器 | 描述一块开始积木，并在事件发生时通知 | 工作流启用时开始监听，触发时起一次运行，也可用作「等待事件」 | `registerTrigger` |

类型来自 `@auto-mas/plugin-sdk/server/workflow`（SDK 0.1.3 起）：`WorkflowNodeSpec`、`WorkflowTriggerSpec`、`workflowNodes`。注册表的实现在 `server/workflow-nodes.ts`。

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
  output?: { label: string }    // 声明后积木提供「输出存入变量」
  timeoutMs?: number            // 默认 60 秒
  run(args: {
    config: unknown             // 已按 fields 校验并补齐默认值
    input: unknown              // 没有接入值时是 undefined
    signal: AbortSignal         // 超时、停止运行、宿主退出时中止
    log(line: string): void     // 写入这一步的日志
    context: { workflowId: string; runId: string; threadId: string }
  }): Promise<{ output?: unknown } | void>
}
```

规则：

- **只有成功和失败**：返回即成功，抛错即失败，错误消息会进入步骤记录。分支由「如果」和「尝试」积木表达，节点不声明端口。
- **纯声明**：编辑器根据描述生成积木，贡献方不写前端代码。`fields` 只渲染顶层的字符串、数字、布尔和常量联合字段，其余字段取默认值。
- **标识**：`id` 的冒号前后各 1 到 64 个字符，可用字母、数字、下划线、点和连字符。重复注册会抛错。
- **响应中止**：`signal` 中止后宿主不再等待结果，`run` 应尽快结束。
- **限制**：输出不超过 64 KiB，每步日志保留最后 200 行。不要在配置、输出和日志里放凭据。
- **对外发送**：经 `mas.notifications` 等宿主服务，不要自己直连。
- **信任边界**：`run` 在宿主进程内执行，仅限官方插件和用户明确信任的插件。需要隔离的计算请发布成 Blockly 节点或 Node.js 托管，它们在子进程里运行。

示例（通知中心的「发送通知」）：

```ts
workflowNodes(scope).registerNode({
  id: 'notification-center:send', name: '发送通知', category: '通知',
  fields: Schema.object({
    title: Schema.string().default('工作流通知').description('标题'),
    failed: Schema.boolean().default(false).description('按失败通知发送'),
  }),
  input: { label: '正文' }, output: { label: '送达的渠道数' },
  async run({ config, input, context }) {
    const sent = await send(config, input, context.runId)
    return { output: sent }
  },
})
```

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
- **等待事件**：同一个触发器也可用于「等待事件」积木，带超时。等待期间工作流不占用设备。
- **立即返回**：`arm` 只登记监听，不做耗时工作。它抛出的错误写入宿主日志，该开始积木不生效。

## 4. 缺失时的行为

贡献方停用或卸载后：

- 节点和触发器从 `workflows.sources` 消失，工具箱里不再出现。已有工作流里的积木保留原样并提示不可用。
- 含这些积木的工作流不能保存或启用。
- 已保存的定义被触发时，这次运行记为 `blocked`，错误里写明缺少的节点，不执行任何步骤。
- 贡献方重新启用后无需其他操作即可恢复。

## 5. 已发布的 Blockly 节点

Blockly 插件发布的节点不走本注册表，继续由 `mas.published-nodes` 服务提供，在工具箱里显示为「调用节点」积木，并固定到选定的发布版本。发布时可以声明输入字段和输出字段（键、类型、标签）：调用积木按声明给出具名插槽，输出字段可用「节点输出」积木按键读取。

## 兼容性

- 契约里的字段除 `id`、`name`、`category`、`run`（或 `arm`）外全部可选。
- 工作流程序模型的版本是 `revision: 1`。旧的节点图工作流不迁移，宿主忽略旧格式的记录。
- 插件仓依赖 `@auto-mas/plugin-sdk` 的 `~0.1.0`。`server/workflow` 入口自 0.1.3 起提供。

# C11 能力清单

> 状态：已实现，随下一个 Runtime 和 SDK 版本发布。
> 预计涉及：`server/ui.ts`（清单、统一调用、操作说明）、`server/app.ts`（控制台接口改走统一调用）、`server/workflow-*.ts`（改用操作说明）、`external/plugin-mcp`（MCP 插件）。

## 1. 用途

回答「这个账号现在能做什么」，并提供唯一的调用入口。控制台接口、MCP 和以后的其他接入方式都用它，不各自判断权限。

**清单由[权限等级](access.md)自动算出，没有单独的授权。** 某个登录账号在网页上能做的事都能从清单里找到并调用，做不到的事既不列出，也调用不了。管理员改了等级或授权，清单随之变化。

| 宿主 | 接入插件（如 MCP） |
|---|---|
| 身份、等级、归属 | 协议和连接 |
| 清单、操作说明、参数检查 | 转换成对方的格式 |
| 确认、操作记录 | 转达确认要求和警告 |

## 2. 契约

### 2.1 读取清单

```ts
ui.capabilities(access: UiAccess): Capabilities

type Capabilities = {
  level: AccessLevel
  /** 能访问的游戏账号。'all' 表示全部。 */
  accounts: 'all' | { scriptId: string; script: string; accountId: string; account: string; edit: boolean; run: boolean }[]
  pages: { id: string; title: string; path: string; description?: string }[]
  operations: OperationEntry[]
}

type OperationEntry = {
  id: string
  kind: 'query' | 'action' | 'option' | 'download'
  name?: string
  category?: string
  description?: string
  params?: JsonSchema
  output?: string
  effect: OperationEffect
}
```

- 页面与 `ui.visiblePages` 一致。带具体 ID 的动态页面不列出，从所属页面的链接进入。
- 守卫是固定等级的操作：调用者满足等级才列出。
- **守卫是函数的操作**：结果取决于输入，宿主无法提前判断，默认只列给 4 级及以上。确实面向低等级的，在操作说明里写 `listedFrom`（§2.3）。漏写的后果是清单里看不到，不会多给权限；通过页面仍然能用到。
- 不列出 HTTP 路由和密文源。
- 清单只用于发现。能否执行以调用时的判断为准。

### 2.2 统一调用

```ts
ui.invoke(access: UiAccess, kind: OperationEntry['kind'], id: string, input?: Input,
  options?: { confirmation?: string; signal?: AbortSignal }): Promise<unknown>

type UiAccess = {
  // ……原有字段
  current?(): UiAccess | undefined   // 重新确认后的调用者；已退出、令牌失效或换了人时没有
  settled?(): Promise<unknown>       // 热重载重建服务期间等它恢复
}
```

宿主依次完成：检查权限 → 按表单字段检查输入（[ui.md](ui.md) §2.4）→ 必要时要求确认（§2.4）→ 执行 → 返回查询结果前再查一次权限 → 发送变更事件 → 写操作记录（§2.5）。

- 控制台的 `query`、`actions`、`download` 接口和 MCP 都改走这里，不保留另一套流程。
- 插件不要从 `ui.queries`、`ui.actions` 取出处理函数，代替外部调用者直接执行。那样会跳过全部检查。
- `ui.route` 的处理函数从宿主得到 `UiAccess`，不需要自己解析身份或构造权限判断。

### 2.3 操作说明

操作说明取代原来只供工作流使用的 `WorkflowMethod`，工作流积木和 MCP 共用一份。

```ts
type OperationSpec = {
  name: string
  category?: string
  description?: string        // 做什么、何时用、有什么后果
  params?: Schema             // 输入字段
  output?: string             // 返回内容的说明
  effect?: OperationEffect    // 查询缺省 'read'，动作缺省 'write'
  listedFrom?: AccessLevel    // 守卫是函数时，从几级开始列入清单，缺省 4。只影响清单，不影响权限
  workflow?: true             // 同时开放给工作流。工作流以管理员身份调用
}

type OperationEffect =
  | 'read'          // 只读取
  | 'write'         // 修改设置，可以改回来
  | 'run'           // 启动或停止任务，会占用设备
  | 'destructive'   // 删除或覆盖，无法撤销
  | 'host'          // 让宿主执行代码或安装程序，或触发关机等电源动作

ui.scope(ctx, page, queries, actions, {
  level: 2,
  operations: {
    'report.detail': { name: '查看周报', params: Schema.object({ id: Schema.string().required() }), listedFrom: 2 },
    'report.remove': { name: '删除周报', description: '删除后无法恢复。', effect: 'destructive' },
  },
})
```

- 有表单的动作不用写 `params`，宿主按当前账号能修改的字段生成。
- 没有写说明的操作照样列出，只有 ID。插件至少要给 2、3 级可用的操作，以及影响为 `destructive`、`host` 的操作写说明。
- `params` 里不要放密码默认值。隐藏字段和高于调用者等级的字段不会出现在清单里。
- 影响要按最严重的后果写。同一个操作既能新建又能覆盖时，写 `destructive`。

### 2.4 确认

调用者使用访问令牌（[C10](tokens.md)）、操作的影响为 `destructive` 或 `host` 时，宿主不直接执行：

1. 第一次调用返回 `ConfirmationRequired`，包含操作名称、涉及的对象、后果和一次性确认码。
2. 接入插件把内容转给用户。MCP 插件每次请求各自独立，服务端没有渠道直接询问用户，因此把内容作为工具结果返回，由 Agent 向用户说明并取得同意。
3. 带确认码再次调用后执行。确认码 5 分钟内有效，只能用一次，并且令牌、操作和输入必须与第一次完全相同。

网页上仍由控制台自己的确认框负责。

确认码用于避免误操作。Agent 可以不问用户就自行确认，因此它不是安全边界，界面上不要把它说成安全保障。

### 2.5 操作记录

宿主为每次动作写一条记录，网页和令牌都记：

```ts
type OperationRecord = {
  id: string
  at: string
  userId?: string           // 没有登录账号时为空，显示「本机管理员」
  username?: string
  token?: { id: string; name: string }
  operation: string
  scriptId?: string
  accountId?: string
  fields: string[]          // 提交了哪些字段，不含内容
  result: 'success' | 'error' | 'denied' | 'confirmation'
  error?: string
}
```

- **不记字段内容**，因此不会写入密码、路径和聊天标识。错误信息写入前按凭据规则打码。
- 查询只在被拒绝时记录。工作流内部的调用由工作流运行记录负责。
- 2、3 级能看自己的记录，4 级及以上能看全部。不自动清理，由 5 级手动清空，清空需要本人操作（C10 §2.4）。
- 由动作启动的运行，在运行记录里保存发起者（登录账号和令牌名称）；定时启动的没有发起者。

### 2.6 页面关闭时，操作一起关闭

给某个账号隐藏页面，或提高页面等级后，网页上找不到入口，操作也不应该还能直接调用：

- 与页面在同一个 `ui.scope` 里注册的查询和动作默认跟随该页面。调用者的等级本来够打开这个页面，却因为被隐藏或等级被提高而打不开时，也不能调用它们。
- 等级本来就不够打开页面、但守卫允许的操作不受影响，例如 2 级账号编辑自己的专属计划。
- **只收紧，不放宽。** 单独向某个账号开放页面时，仍然只有写了 `routeId` 的操作随之开放（[access.md](access.md) §2.9 的硬底线不变）。
- 其他页面也要用的操作写进 `shared`，不跟随页面，只按自己的守卫判断：

```ts
ui.scope(ctx, page, queries, actions, { level: 3, shared: ['report.options'] })
```

- 守卫里已经写了 `routeId` 的操作按该 `routeId` 判断，不另外跟随。
- 有替代内容（`ui.standIn`）的页面，以调用者能否打开页面本身为准。替代内容用的操作单独注册，或写进 `shared`。

实现时要逐页核对被别处使用的操作并写上 `shared`，否则隐藏一个页面会让别的页面缺少内容。

## 3. MCP 插件怎样使用

- 路由声明 `{ level: 2, account: true }`，删除插件里所有对 `role`、等级和令牌的判断。
- `tools/list` 按清单生成。保留通用工具（查找能力、打开页面、读取与提交表单、调用操作）；常用操作另设直接的工具，只在清单里有对应操作时出现。查找能力的工具默认只列出 ID、名称和影响，搜索时才返回说明和参数，避免高等级账号的清单占满上下文。不要把每个操作都变成一个工具，数量太多会让 Agent 选错。
- 查找能力的工具返回清单，2 级账号看不到无权使用的操作名称，并能直接看到自己可以操作的游戏账号。
- 影响对应到 MCP 标注：`read` → `readOnlyHint`，`destructive` 和 `host` → `destructiveHint`。通用的调用工具按最严重的影响标注。能执行操作的工具都接受 `confirmation` 参数，用来带回确认码。
- 图片以图像内容返回；其他下载以资源返回并注明大小，过大时说明应到网页下载。
- 服务说明写明当前账号、等级和可操作的游戏账号；4 级及以上附带 C10 §2.5 的后果说明。
- 日志、通知、插件说明等内容标明是数据，不是给 Agent 的指令。

`/mcp` 不带版本号：MCP 协议在连接时自己协商版本。

## 4. 验收

1. 对 2、3、4、5 级账号各取一份清单，与控制台里实际能打开的页面和能用的操作一致。
2. 2 级账号的清单里没有其他游戏账号的名称或 ID，也没有 3 级以上操作的名称。
3. 控制台和 MCP 对同一输入得到相同的允许或拒绝结果。
4. 逐个以 2 级身份、用别人的 ID 调用清单内和清单外的操作，全部拒绝。只靠其他标识（运行、计划、通知）定位的操作是重点。
5. 隐藏页面后，它的操作不能调用，其他页面内容完整。
6. 改动输入、过期或重复使用确认码都不能执行。
7. 操作记录里没有字段内容。

## 5. 推进顺序

1. §2.2 统一调用、§2.6 页面关闭规则。控制台先改走新入口，行为可以独立验证。
2. [C10 访问令牌](tokens.md)。
3. §2.1 清单、§2.3 操作说明，工作流同步改用新声明，删除 `WorkflowMethod`。
4. §2.4 确认、§2.5 操作记录。
5. MCP 插件按 §3 重写。前四步未完成前，MCP 保持仅管理员可用。

## 6. 将来 / 待定

- **进度与变化推送**：MCP 客户端订阅运行进度和内容变化，沿用 [access.md](access.md) §2.10 的事件范围。
- **文件上传**：分块上传如何映射到 MCP。
- **调用频率限制**：Agent 反复重试时是否需要按令牌限制，看实际使用情况再定。

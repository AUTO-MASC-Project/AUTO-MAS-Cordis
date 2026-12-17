# 专项适配契约

写给专项适配（游戏或脚本执行器）的开发者。契约由三份互相独立的能力组成，按需取用。**一个都不用也能运行**，现有适配器无需修改。

| 能力 | 适配器做什么 | 宿主做什么 | 入口 |
| --- | --- | --- | --- |
| 动作上报 | 说出“正在做什么、做完没有” | 写入时间线，历史与调度中心展示 | `options.task` 或 `AdapterSpec.parseTaskLog` |
| 运行结果 | 说出“整体做完了没有” | 保存到运行记录，历史展示 | `options.result` |
| 日志观察 | 运行中边读日志边累计（掉落、剩余理智等），结束时交出摘要 | 逐行喂日志，结束时取摘要并存为运行结果 | `AdapterSpec.observeLog` |
| 运行中通知 | 脚本还在跑时提醒用户 | 去重、限量后分发 | `options.notice` |
| 通知 | 不直接参与 | 读取运行记录和队列结果后分发 | 无，由结果自动驱动 |

模拟器、ADB 设备和游戏由宿主按专项的 `AdapterSpec.targets` 声明准备，结果通过 `options.target` 交给专项，见[启动目标契约](contracts/targets.md)。

三者之间只通过运行记录里的数据相连：适配器不知道通知，通知不知道适配器。

类型来自 `@auto-mas/plugin-sdk/server/run-lifecycle`：`AdapterTaskEvent`、`RunResult`、`TaskLogParser`。校验的纯函数在 `server/adapter-contract.ts`。

## 1. 动作上报

适配器按顺序做一串事，每件事用一个事件描述。

```ts
type AdapterTaskEvent = {
  id?: string                // 稳定标识，默认等于 label
  label: string              // 展示文本
  status: 'started' | 'completed' | 'failed' | 'skipped' | 'cancelled'
  at?: string                // 事件在上游发生的时间，ISO 8601
  message?: string           // 结果摘要或原因，≤ 2000 字符
  progress?: { current: number; total?: number }
  detail?: Record<string, string | number | boolean>   // ≤ 16 项，值 ≤ 200 字符
}
```

两种写法，进入同一条路径，时间线上无差别：

- **主动上报**：`options.task?.({ id: 'startup', label: '启动游戏', status: 'started' })`。适合不经过日志的适配器。
- **日志解析**：在 `AdapterSpec` 提供 `parseTaskLog(line, { script })`，返回一个事件、事件数组或 `undefined`。例如日志出现 `StartUp Start` 返回 `started`，出现 `StartUp Completed` 返回 `completed`。

规则：

1. 一件事用 `started` 开始，以 `completed`、`failed`、`skipped` 或 `cancelled` 结束。同一 `id` 可以重复出现（循环刷图），只有紧邻且 `id` 与状态都相同的事件会被合并。
2. `id` 用于去重、统计和引用，不随界面文案改变。`label` 可以随语言和版本变化。
3. 解析器必须是无副作用的纯函数。抛异常或返回无效事件只会丢弃该事件，不会中断脚本。主动上报的无效事件同样丢弃，并在任务日志写一行“专项事件无效，已忽略”。
4. 第一个动作事件视为脚本已启动，宿主会据此完成“启动脚本”阶段。
5. 脚本中断时，宿主为仍在进行的动作补 `failed` 或 `cancelled`，并把失败原因前缀为动作名。适配器不需要补事件。
6. 事件只在脚本运行期间有效，收尾阶段之后的调用被忽略。
7. 不要把账号、令牌和私有路径写进 `label`、`message` 或 `detail`。它们会出现在历史、托管访问页和通知里。

## 2. 运行结果

```ts
type RunResult = {
  outcome: 'completed' | 'incomplete' | 'failed'
  summary?: string           // 一两句话，≤ 1000 字符
  notify?: 'default' | 'suppress'
  fields?: Record<string, string | number | boolean>   // ≤ 20 项
  sections?: { title: string; rows: { label: string; value: string | number | boolean }[] }[]
}
```

`sections` 承载掉落、理智这类明细，宿主按“标题加键值行”渲染，不认识任何游戏。单项不卡小：最多 20 节、每节 200 行，行名 ≤ 100、值 ≤ 500 字符，整份结果序列化后 ≤ 64 KiB，超出会被拒绝。

调用 `options.result?.(...)`，多次调用以最后一次有效的为准。

- `outcome` 是适配器对结果的判断，**不会改变运行状态**。真正失败请抛异常，宿主据此把运行记为失败。
- `incomplete` 表示脚本正常退出，但没做完交代的事（体力不足、部分任务跳过）。它不是错误，但值得提醒用户。
- 传入无效结果会抛出 `TypeError`，与 `options.output` 一致，让开发期立刻发现。
- 与 `options.output` 的区别：`output` 是给工作流下游节点读取的任意 JSON，宿主不解释；`result` 是给人看的结论，宿主会解释。

## 3. 日志观察器

日志里的统计（比如多个关卡的掉落合计、剩余理智）要边跑边累计，不能等结束后回头扫日志：保存的日志有行数上限（默认 4000 行），长任务的早期内容会被挤掉。

```ts
observeLog?: (script) => { line(text: string): void; finish(outcome: 'success' | 'error' | 'cancelled'): RunResult | undefined }
```

- 每次运行新建一个观察器，状态不会串到下一次运行。
- 宿主把适配器写出的每一行日志（已经过适配器的脱敏）交给 `line`，运行结束时调用一次 `finish`，结果存为 `run.result`。
- 适配器自己调用过 `options.result` 时，以适配器的为准，观察器的结果不使用。
- 失败的运行也会调用 `finish`，`outcome` 参数让适配器写出“失败前已经拿到了什么”。
- 观察器抛异常或返回无效结果只会被忽略并记一行日志，不影响脚本。
- 与 `parseTaskLog` 互补：后者逐行产出时间线事件，前者累计整个运行的摘要。

## 4. 运行中通知

```ts
options.notice?.({ key: 'sanity-low', title: '理智将尽', text: '剩余 1/210', failed?: boolean })
```

- 同一次运行里相同 `key` 只发一次，每次运行最多 10 条，超出或无效的通知被丢弃并在日志记一行。
- 只在脚本运行期间有效。
- 宿主发出 `mas/run-notice` 事件，通知中心据此分发。适配器自己不接触渠道。
- 这是给适配器预留的出口。是否使用由各适配器决定，宿主不会自动产生这类通知。

## 5. 通知

适配器无需调用任何通知接口。运行结束后，通知中心读取运行记录：

- 未调用 `result`：行为与以前相同，运行出错才算失败通知。
- 调用了 `result`：正文追加 `outcome` 与 `summary`，`payload` 带上 `outcome`、`summary`、`fields`，供各渠道使用。`outcome` 不是 `completed` 的运行按失败通知处理，“仅失败时通知”的渠道也会收到。
- 已取消的运行永远不按失败处理。
- **账号级**：每个账号的运行结束时发一条，带 `sections` 里的完整明细。
- **队列级**：队列结束时通知中心再发一条汇总，只关心各账号的完成情况：多少完成、失败、没做完、被取消，以及每个账号一行（名称、状态、`outcome`、`summary`、错误）。明细留在账号级通知里。队列汇总由 `mas/queue-finished` 事件驱动。
- 两种通知都使用 `task` 类型，`payload.type` 分别为 `run.finished`、`run.notice`、`queue.finished`，渠道可据此区分。仅有一个账号的队列会同时收到两条，需要时由渠道按 `payload.type` 过滤。
- 适配器自己已经通知了用户：声明 `notify: 'suppress'`，宿主不再发送。需要自行发送时，请通过 `mas.notifications` 服务而不是自建渠道，这样发送记录和渠道配置保持统一。

## 6. 运行前后更新与用户脚本

适配器的自动更新（MaaCore、BAAH、MaaFW、MaaEnd、OK-WW 等）不进宿主，由各自插件挂在 `mas/before-script` 或 `mas/after-script` 上完成，参考 `plugin-maa-updates`：

- 用 `options.report('script-update', 'started' | 'completed' | 'failed' | 'cancelled', 文本)` 上报，历史里会显示“脚本更新”阶段。
- 更新目录若与其他托管共用，在 `mas/script-resource-keys` 里加资源键，宿主据此避免并发运行互相覆盖。
- 更新失败时由插件自己的配置决定是中断（抛错）还是继续（只上报 `failed`）。
- 更新发生在重试循环之外，因此一次运行只更新一次。

用户在账号或队列上配置的前后脚本由宿主执行（`server/user-scripts.ts`），不属于适配器。顺序是：队列前置 → 各账号（更新 → 账号前置 → 专项运行及重试 → 账号后置）→ 队列后置。脚本失败只通知，不中断运行。

## 7. 账号切换约定

切换游戏账号（登录、换号）由各专项自己完成，宿主不规定做法，只约定它怎么被看见：

- 切号作为一个动作上报，`options.task({ id: 'account-switch', label: '切换账号', status })`，失败时 `failed` 并写明原因；这样历史、调度中心和通知里的表现一致。
- 凭据只放在密码类字段里，由宿主密封保存；运行时用 `options.credentials.reveal()` 取用，取出的值由宿主自动打码，见[凭据契约](contracts/credentials.md)。`loginAccount` 用于展示时要打码。
- 切号失败不应让后续账号一起失败：抛出的错误只结束当前账号，重试由宿主按次数处理。确定重试也无济于事时抛 `NonRetryableError`。
- 运行中写进脚本目录的配置、登录态等，一律通过 `options.files` 交给宿主托管，由宿主在运行结束和崩溃后还原。每个专项必须声明 `isolation`，做不到时声明例外，见[配置隔离契约](contracts/isolation.md)。

## 8. 通用脚本的扩展字段

通用脚本支持：配置文件路径加每账号配置来源（运行前换入账号配置，运行后保存并还原原配置）、日志文件跟随、追踪进程、成败日志的关键字与正则匹配、推送日志，以及从 JSON 模板导入。实现见 `server/general-extras.ts` 与 `server/general-result.ts`。

## 9. 配置表单分组

- 字段可声明 `section`，同名字段在托管或账号表单中合成一张可折叠卡片，卡片顺序取第一个声明它的字段。用 `scriptSections`、`accountSections` 为卡片补充 `description` 和默认 `collapsed`，适配器的声明优先于宿主默认值。
- 宿主自带的卡片：托管表单为「基本信息、专项配置、关联设备、计划表、运行限制」，账号表单为「基本信息、登录凭证、专项配置、运行设备、计划表、前后脚本、单独通知」。「计划表」只在专项有 `plannable` 字段时出现。未声明 `section` 的专项字段归入「专项配置」。账号、密码、服务器、UID 等登录信息放入「登录凭证」。
- 覆盖档案、JSON 计划、调试和自动更新等少用的分组默认折叠。字段少于 5 个的表单可以不分组。
- 声明式字段表达不了的界面才用插件自带的字段编辑器：用 `ui.fieldEditor(ctx, name, { root, entry, access?, parse?, hosted? })` 登记（浏览器模块以 `builtin:field.<name>` 发布），字段写 `kind`（值的形状，只能是 `text`、`textarea`、`select`、`json`、`json-object`）加 `editor: name`。用了 `editor` 的 `scriptFields` / `accountFields` 必须在 `exceptions` 里声明 `ui.editor` 并在 `scope` 列出字段键，否则专项登记失败。宿主先按 `kind` 做基础校验，再调用 `parse`（必须幂等）；实现 `hosted` 的编辑器字段才能列入 `hostedAccountFields`。模块导出的 `mount(element, context)` 可用 `context.query` / `context.act` 调用插件查询和动作，用 `context.render({ blocks })` 让宿主绘制 `task-list`、`fields`（可 `disabled`）、`notice` 和 `actions`（可带 `confirm`），类型见 `web/plugin-field-kit.ts`。完整规则见 [contracts/ui.md](contracts/ui.md) §2.6。

## 10. 原版配置导入

- `fromLegacy(legacy, scope)` 只在导入原版 AUTO-MAS 数据时调用一次。宿主经 `prepare`、`prepareAccount` 保存结果，校验失败（例如本机缺少程序）时把结果作为编辑页的初始值，首次保存后丢弃。
- 原始配置不入库，编辑页不再读取旧配置。只返回能确定映射的字段，不返回明文凭据。

## 11. 计划表与游戏日

- 按天变化的设置只在 MASC 的计划表里配置（[contracts/plans.md](contracts/plans.md)）。专项在 `scriptFields` / `accountFields` 上标 `plannable`，宿主在运行快照里把当天的值合并进 `script.adapterConfig` / `script.accountConfig`，专项照常读取即可；不得再有自己的计划存储或按星期取值的逻辑，`usesPlan` 与"计划 = 任务列表"已删除。
- "今天"只来自宿主：运行时用 `script.day`（`GameDay`），运行之外用 `gameDay(clock, now)`（`@auto-mas/plugin-sdk/server/game-clock`）。服务器换日时间不是北京时间 04:00 时声明 `AdapterSpec.gameClock`。
- 计划的生效情况写在 `script.plan`，宿主在调用 `run` 前记一行「今日计划」日志。原版计划表的迁移和脚本自带周计划的导入分别走 `AdapterSpec.plans.fromLegacy` 与 `plans.importers`。

## 数据归属

| 内容 | 谁保管 |
| --- | --- |
| 上游日志格式、状态判断、账号私有配置和凭据 | 适配器 |
| 事件时间线、运行结果、历史展示、实时展示 | 宿主 |
| 通知渠道、路由、去重和发送记录 | 宿主 |

适配器不得直接写运行记录，也不得绕过 `mas.notifications` 向外发送。

## 兼容性

- 新字段全部可选。旧的 `parseTaskLog(line)` 单参数签名继续有效。
- 没有 `taskId` 的历史记录按 `taskLabel` 显示。
- 只有 `parseTaskLog` 的适配器，历史里缺少动作事件的旧记录仍会按日志重放。
- 适配器仓依赖 `@auto-mas/plugin-sdk` 的 `~0.1.0`。使用 `options.task` 与 `options.result` 前，请确认运行的宿主版本已包含它们。旧宿主上这两个选项是 `undefined`，用 `?.` 调用即可平稳降级。

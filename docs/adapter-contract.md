# 专项适配契约

写给专项适配（游戏或脚本执行器）的开发者。契约由三份互相独立的能力组成，按需取用。**一个都不用也能运行**，现有适配器无需修改。

| 能力 | 适配器做什么 | 宿主做什么 | 入口 |
| --- | --- | --- | --- |
| 动作上报 | 说出“正在做什么、做完没有” | 写入时间线，历史与调度中心展示 | `options.task` 或 `AdapterSpec.parseTaskLog` |
| 运行结果 | 说出“整体做完了没有” | 保存到运行记录，历史展示 | `options.result` |
| 日志观察 | 运行中边读日志边累计（掉落、剩余理智等），结束时交出摘要 | 逐行喂日志，结束时取摘要并存为运行结果 | `AdapterSpec.observeLog` |
| 运行中通知 | 在 `AdapterSpec.notices` 声明种类，运行中按 key 发出 | 脱敏、加前缀、去重限量，存进收件箱后按规则分发 | `options.notice` |
| 通知 | 不直接参与 | 读取运行记录和队列结果，存进收件箱后按规则分发 | 无，由结果自动驱动 |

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

### 3.1 启动脚本程序并跟随日志文件

启动 Windows 脚本程序的专项一律用 `@auto-mas/plugin-sdk/server/native-program`，不得在插件里复制进程启动、日志跟随或空闲检查的代码。

```ts
runObservedProcess(script, options, files: { directory, filenames }, observation, { closeOnCompletion?, linger? }): Promise<void>

type NativeObservation = {
  consume(line: string, source: 'process' | 'file'): void
  readonly complete: boolean
  readonly failed?: boolean
  finish(processError?: unknown): void
}
```

- 宿主启动 `script` 描述的进程，同时跟随目录里匹配 `filenames` 的日志文件。启动前已有的内容不读，运行中新建或轮转的文件会接着读。进程输出和日志文件的每一行都写入运行日志，再交给 `consume`。
- 同一行可能既出现在进程输出里又写进日志文件，要计数时只认一种 `source`。
- `failed` 为真时立即停止进程。`complete` 为真后，进程默认等它自己退出。声明 `closeOnCompletion` 时到时停止，数字是宽限毫秒数，`true` 等于 1500。
- 启动的只是启动器、真正干活的是另一个进程时，用 `linger` 报告它是否还在运行，宿主继续跟随日志直到完成、失败或它退出。
- 启动前调用 `closeRunningPrograms(programs, { signal, log, executionTarget: script.executionTarget })`，关闭上次留下的或用户自己打开的同一个脚本程序，让脚本从刚打开的状态开始。必须在写脚本配置之前调用，否则旧进程退出时可能覆盖写入的内容。
  - `programs` 是绝对路径，列出会读写同一份配置的全部程序（界面、后端、内置 Python）。只结束路径完全相同的进程，以及它启动的、程序也在同一目录里的子进程；它启动的模拟器和游戏不受影响。
  - 只处理本轮所在会话的进程。另一个会话（主桌面或桌面分身）里开着同一个程序时报错，因为两边共用一份配置。
  - 读不到路径的同名进程无法确认，15 秒内没有退出的进程无法关闭，这两种情况都报错，不启动第二个实例。
  - 只用于运行。打开原生编辑器、更新脚本程序和还原上次中断的改动仍用 `assertWindowsProgramIdle`，发现程序开着就提示用户关闭，不替用户关。
- `finish` 在读完最后一行后调用一次，抛错即本次运行失败。进程由宿主因 `complete` 或 `failed` 停止时没有 `processError`。用户停止或日志超时不会调用 `finish`。
- 同一模块还提供 `windowsOnly`（用于 `AdapterSpec.supports`）、`runningPrograms`、`assertWindowsProgramIdle`、`openNativeEditor`、`existingPath`、`configName`、`requiredText`、`optionalText`。

## 4. 运行中通知

完整规则见[通知契约](contracts/notifications.md)，这里只列专项需要知道的部分。

```ts
// AdapterSpec
notices: [{ key: 'six-star', title: '公招出六星', level: 'success' }]
// 运行中
options.notice?.({ key: 'six-star', title: '喜报：公招出六星', body: '本次公开招募出现了六星干员。' })
```

- 先在 `AdapterSpec.notices` 声明每种通知（key、名称、默认级别、默认开关），未声明的 key 被丢弃并在日志记一行。key 只写本地部分，宿主加上专项前缀（`maa:six-star`）。
- `RunNotice` 是 `{ key, instance?, level?, title, body, fields?, attachments? }`。级别为 `info`、`success`、`warning`、`error`，省略时取声明的默认级别。`instance` 区分同一种通知的不同对象（如队伍名）。
- 同一次运行里 `key + instance` 相同的只发一次，每次运行最多 10 条。长度和附件上限见通知契约 §2.2，超出或无效的通知被丢弃并在日志记一行。
- 内容不固定的消息声明一个 `freeform: true` 的通用消息种类（每个专项最多一个），之后标题和正文随意。它默认推送到共享渠道、不发给账号接收方，管理员可以按插件关掉，宿主限制每分钟推送的条数。固定会发的通知仍声明成具体种类。见通知契约 §2.1 第 9 条。
- 标题、正文、字段和文本附件由宿主按本次运行的凭据脱敏；运行抛出的错误信息也会脱敏，错误类型不变。图片附件无法脱敏，不得包含凭据。
- 只在脚本运行期间有效。宿主发出 `mas/run-notice` 事件，通知中心据此存档和分发。适配器自己不接触渠道。

## 5. 通知

适配器无需调用任何通知接口。运行结束和队列结束时，宿主生成 `host:run.finished`、`host:queue.finished` 通知（级别按结果计算，`error` 时附运行日志末尾 64 KiB 以内的完整行），先写进通知中心的收件箱，再按用户的推送规则（种类开关、渠道最低级别、队列内只发汇总、托管覆盖、账号单独通知）分发，并逐渠道记录送达结果，失败的可以重试。详见[通知契约](contracts/notifications.md) §2.4 至 §2.6。

- 适配器自己已经通知了用户：在结果里声明 `notify: 'suppress'`，运行结束通知照常进收件箱，但不往外推送。
- 需要在运行之外发通知时，按通知契约 §2.11 声明 `notice.direct` 例外，通过 `mas.notifications` 发送，不得自建渠道。

## 6. 脚本程序更新与用户脚本

脚本程序由「运行环境」统一登记，版本检查和更新由专项的更新模块负责，见[脚本程序契约](contracts/installations.md)：

- 专项在 `AdapterSpec.installation` 声明接受的程序类型，并在插件里注册 `InstallationProvider`（识别、版本和更新模块 `updater`）。发布在 Mirror酱 或 GitHub 的程序用 SDK 的 `releaseUpdater()`。不得在自己的配置里另存程序路径或 CDK。
- 脚本程序自己更新并需要 Mirror酱 CDK 时，专项用 `options.credentials.cdk()` 取得并写入程序的配置，见脚本程序契约 §2.8。
- 启动前先检查更新，有更新就先更新。「运行前更新」默认开启，准备阶段最先执行「更新脚本程序」阶段（`installation`），失败只记警告并沿用当前版本。更新发生在重试循环之外，一次运行只更新一次。
- 宿主为运行和更新登记 `installation:<id>` 与 `path:<安装根目录>` 资源键。其他共用目录仍可在 `mas/script-resource-keys` 里补充。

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
- 宿主自带的卡片：托管表单为「基本信息、脚本程序、专项配置、关联设备、计划表、运行限制、通知」，账号表单为「基本信息、登录凭证、专项配置、运行设备、计划表、前后脚本、单独通知」。「脚本程序」只在专项声明 `installation` 时出现，「计划表」只在专项有 `plannable` 字段时出现，「通知」「单独通知」只在启用通知中心时出现。未声明 `section` 的专项字段归入「专项配置」。账号、密码、服务器、UID 等登录信息放入「登录凭证」。
- 覆盖档案、JSON 计划、调试和自动更新等少用的分组默认折叠。字段少于 5 个的表单可以不分组。
- 内容要到运行时才知道的界面（任务队列、按所选档案或项目生成的设置）也用声明式：字段写 `kind: 'form'`（子表单）或 `kind: 'list'`（可重复添加的列表）加 `form: 表单源名`，用 `ui.formSource(ctx, name, { kind, load, access?, parse?, level? })` 在服务端描述内容，宿主负责绘制和即时校验。字段旁需要按钮时用 `actions`。提交的值仍要在插件里按自己的格式校验。见 [声明式界面契约](contracts/ui.md) §2.6。
- 现有声明式组件做不到又确实需要的，给宿主补一种通用组件，再由专项声明使用。插件不能自带字段编辑器。
- 管理员和用户使用同一张账号表单，读写同一份账号数据，按等级裁剪。字段或分组用 `level` 声明谁能改，用 `readLevel` 声明谁能看，不声明为 4，即只有管理员可见。登录凭证、关卡、任务等业务内容写 2，环境档案、设备实例写 3，路径、命令和启动参数保持 4。`prepareAccount(script, input, previous, accountId)` 收到的是合并后的完整配置，不需要判断等级。规则见 [contracts/access.md](contracts/access.md)。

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
| 通知种类的声明 | 适配器（`AdapterSpec.notices`） |
| 收件箱、推送规则、渠道路由、去重和送达记录 | 宿主（见 [contracts/notifications.md](contracts/notifications.md)） |

适配器不得直接写运行记录，也不得绕过 `mas.notifications` 向外发送。

## 兼容性

- 新字段全部可选。`parseTaskLog` 只有 `parseTaskLog(line, { script })` 一种签名，不用 `script` 时可以不写第二个参数。
- 没有 `taskId` 的历史记录按 `taskLabel` 显示。
- 动作事件只在运行时产生。缺少动作事件的旧记录按原样显示，不会再用日志补出时间线。
- 适配器仓依赖 `@auto-mas/plugin-sdk` 的 `~0.1.0`。使用 `options.task` 与 `options.result` 前，请确认运行的宿主版本已包含它们。旧宿主上这两个选项是 `undefined`，用 `?.` 调用即可平稳降级。

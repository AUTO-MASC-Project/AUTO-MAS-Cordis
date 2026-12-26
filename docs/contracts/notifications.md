# C4 通知契约

> 所属契约体系与例外原则见 [README.md](README.md)。
> 状态：已实现
> §1 的现状数据来自 2026-12-17 对 server/、web/ 与 external/plugin-* 最新代码的审计（改造前）；宿主、专项与渠道插件的改动见 §3。
> 目标读者：宿主（server/、web/）、专项适配插件和通知渠道插件（external/plugin-*）的维护者。

## 0. 一句话

**专项和插件只说"发生了什么"：一条有类型、有级别、有稳定 key 的通知；宿主负责脱敏、存进收件箱、按用户的规则分发到渠道，并记录每个渠道的送达结果。渠道插件只负责"怎么送"，宿主里不再出现任何渠道 id。**

## 1. 现状与问题

### 1.1 专项发出的通知

- 运行中通知只有 `RunNotice { key, title, text, failed? }`（server/run-lifecycle.ts:148），没有级别、字段、附件，`failed` 是唯一的分类。宿主按 `key` 在一次运行内去重，每次运行最多 10 条（server/execution.ts:433、467-476；server/adapter-contract.ts:7-9、99-103）。
- 宿主把它包装成 `type: 'task'` 的通知（server/notifications/digest.ts:104-107）。"仅失败时发送"的渠道因此会把喜报类通知一起过滤掉。
- key 由各处自己起，没有命名空间，也没有目录可供用户开关：

| 发出方 | key | 位置 |
|---|---|---|
| maa | `six-star`（两处重复实现） | plugin-maa/src/native-maa.ts:232、src/shared/game-plugins/maa.ts:415 |
| bettergi | `fatal`、`party:<队伍名>`、`combat-script`、`back-to-main`、`task-lock`、`missing:<uid>` | plugin-bettergi/src/lib/game-plugins/bettergi-report.ts:84-89、97、121、124、127、129、188 |
| whimbox | `whimbox-update-failed` | plugin-whimbox/src/lib/game-plugins/whimbox.ts:198 |
| 宿主·配置隔离 | `managed-files-restore` | server/adapters.ts:247 |
| 宿主·账号前后脚本 | `user-script:<label>` | server/execution.ts:488-494 |
| 宿主·通用脚本推送日志 | `push:<整行前 200 字>` | server/general-result.ts:90 |

- 其他专项（baah、hsr、m9a、maaend、maafw、mss、node-module、oknte、okww、src、zenless）不发运行中通知，只靠运行结果。`RunResult.notify: 'suppress'` 没有任何专项使用。

### 1.2 运行结果和队列汇总

- `runNotification`、`queueNotification`（digest.ts:93-102、118-135）是纯函数，已经按 `RunResult` 与 `QueueFinished` 生成正文，`payload.type` 区分 `run.finished` / `run.notice` / `queue.finished`。
- 只有一个账号的队列会收到两条（账号级 + 队列级），文档让渠道自己按 `payload.type` 过滤（docs/adapter-contract.md §5），但没有渠道这样做。
- 队列前后脚本失败是另一条硬编码的 `task` 通知（server/builtin-plugins/notification-center.ts:31-32）。
- 运行抛出的错误信息没有经过 C5 的脱敏表：`withCredentials` 只包装了 `log / task / result / notice / output`（server/adapters.ts:301-308），`run.error` 原样进入通知。

### 1.3 用户级设置和账号路由

- 每个渠道插件的配置里各有三个开关：`task`、`community`、`failureOnly`（各插件 shared/notifications/channel.ts:8-12）。用户无法按专项、按条目开关，也无法让某个渠道"只收失败 + 六星"。
- 账号上有四个硬编码字段：`notifyEnabled`、`notifyEmail`、`notifyServerChan`、`notifyWebhook`（server/execution.ts:102-108；server/workspace.ts:52-57）。
  - 路由时宿主按渠道 id 写死映射：`notification-smtp`、`notification-serverchan`、`notifications`（digest.ts:84-91）。
  - Server 酱 SendKey 由宿主专门密封和解密（server/script-manager.ts:182-185、334-339、522；notification-center.ts:19-27）。
  - QQ、Satori 明明能指定接收方，账号却用不了。
  - 账号级路由的通知会忽略渠道自己的事件开关（service.ts:127-136）。
- 原版 AUTO-MAS 的语义（D:/Dev/AUTO-MAS/app/models/config/setting.py:263-300、shared.py:153-170、app/core/notify/manager.py:414-470）如下：
  - 全局"任务结果推送时机"有三档：不推送 / 任何时刻 / 仅失败时。
  - 全局另有"发送统计信息"和"发送六星喜报"两个开关。
  - 每个用户单独有"启用、统计、六星、邮件收件地址、Server 酱 Key"几项。
  - MASC 丢掉了"按条目开关"这层语义。

### 1.4 通知中心与渠道插件

- `NotificationService`（server/notifications/service.ts）只负责分发，没有收件箱、历史和已读状态。去重靠一个最多 1000 项的内存表（service.ts:119-125），重启就清空。发送失败只在"最近发送"一栏留一行，不能重发。
- 渠道接口只有 `send(notification, signal, target?)`，没有能力声明（Markdown、图片、长度上限），各插件各自截断：QQ 截到 1500 字（qqbot.ts:188-189），中国移动按 2000 字分段。
- SDK 只导出 `Notification` 和 `NotificationService` 类型，没有导出 `NotificationChannel`（packages/plugin-sdk/src/server/notifications/service.ts:1）。各插件只能用 `as Parameters<NotificationService['register']>[1]` 绕过类型检查。
- `channel.ts` 被复制了 6 份，已经分叉：smtp、satori、serverchan 有 `target`，cmcc、qqbot、windows 没有。qqbot 没有用 `channelFeature`，而是自己注册（plugin-notification-qqbot/src/index.ts:33-41）。
- 测试发送由每个插件自己挂一个动作。
- Webhook 插件（plugin-notifications/src/lib/integrations.ts）：
  - 有自己的一套目标表和过滤（每个目标各有 `failureOnly`、`community`，见 :63-73）。
  - 发送的是 `message.payload ?? message`（:69），格式没有文档。
  - 还留着旧版明文 URL 的迁移代码（:31-42）。
- 游戏社区签到汇总走专门的 `mas/community-signed` 事件（service.ts:176；plugin-community/src/lib/community/index.ts:839-840、910-912），自己拼 `Notification` 对象。
- 工作流节点 `notification-center:send` 可以把任意 `target` 明文写进工作流配置，包括 Server 酱 SendKey（notification-center.ts:35-60）。

### 1.5 根本原因

通知没有"目录"。宿主不知道某个专项会发哪些通知、默认该不该发、严重到什么程度，于是只能用 `task / community / failed` 三个粗粒度的维度去过滤。渠道也没有类型化的接口，宿主只好按渠道 id 硬编码账号路由。

## 2. 契约

### 2.1 规则

1. **先声明，后发送**：专项在 `AdapterSpec.notices` 里声明自己会发的每一种通知（key、名称、默认级别、默认开关）。其他插件（如游戏社区）通过 `notifications.catalog()` 声明。没有声明的 key 会被丢弃，并在运行日志里记一行。
2. **种类由宿主加前缀**：专项只写本地 key（`six-star`），宿主拼成 `<来源>:<key>`（`maa:six-star`）。宿主自己的种类以 `host:` 开头。来源和 key 都匹配 `^[a-z0-9][a-z0-9.-]{0,63}$`。专项拿到的 `options.notice` 只能写自己名下的种类。
3. **级别只有四种**：`info`、`success`、`warning`、`error`。渠道按级别过滤，取代 `failed` 和"仅失败"。
4. **去重**：同一次运行里，`kind + instance` 相同的通知只发一次，每次运行最多 10 条。`instance` 用来区分同一种通知的不同对象，比如 bettergi 的队伍名、通用脚本命中的日志行。收件箱条目的 id 是确定的（§2.5），同一事件被重放也不会存两份。
5. **脱敏在出宿主之前完成**：运行中通知（标题、正文、字段、文本附件）、运行结果和运行错误都经过本次运行的 C5 `Redactor`。图片附件无法脱敏，专项不得把含凭据的画面作为附件。
6. **一律进收件箱**：每条通知都先写进收件箱，再按规则分发，结果逐渠道回写。用户在规则里关掉的种类不往外推送，但收件箱仍然保存，可以按条件筛选。
7. **渠道只管怎么送**：路由、过滤、截断、重试、送达记录都由宿主负责。渠道插件不保存事件开关，不自建目标过滤，也不再判断"是不是测试"。
8. **宿主里不出现渠道 id**：账号的单独通知改为由渠道声明的"接收方"字段，宿主泛化处理。
9. **通用消息**：每个来源除了具体种类，还可以声明一个 `freeform: true` 的种类，用来发内容不固定的消息，不必为每种新消息先加声明。规则如下：
   - 默认推送到共享渠道，不发给账号的接收方；账号要在「通知内容」里勾选才会收到。
   - 管理员可以在推送规则里按来源关掉它。关掉后任何渠道都不推送，托管设为「开启」、账号勾选、重试旧的失败投递也一样；消息仍存进收件箱。
   - 宿主限频：每个来源每分钟最多推送 5 条（`freeformPerMinute`），超出的只存进收件箱（§2.6）。
   - 固定会发的通知仍然声明成具体种类，用户才能单独开关。以上几条只针对通用消息，不改变具体种类的路由。

   插件与宿主在同一个进程里运行，这个开关用来防止打扰和误发，不是安全边界。

### 2.2 类型（server/notifications/types.ts，新）

```ts
export type NoticeLevel = 'info' | 'success' | 'warning' | 'error'
export const noticeLevels: readonly NoticeLevel[] = ['info', 'success', 'warning', 'error']

/** One kind of notice a source can raise. Declared up front so users can switch it on or off. */
export type NoticeSpec = {
  /** Local key, `^[a-z0-9][a-z0-9.-]{0,63}$`. The host prefixes the source: `maa:six-star`. */
  key: string
  /** Name in the rules page and filters, for example「公招出六星」. */
  title: string
  /** Default level; a notice may raise or lower it per occurrence. */
  level: NoticeLevel
  description?: string
  /** Pushed to shared channels unless the user turns it off. Defaults to true. */
  enabled?: boolean
  /** Sent to an account's own recipients by default. Defaults to `enabled`. */
  account?: boolean
  /**
   * The source's one kind for messages of any content (§2.1 rule 9). Pushed to shared channels by default, to an account's
   * recipients only when the account picks it, to nobody once switched off in the rules, and rate-limited by the host.
   * Cannot be combined with `enabled` or `account`.
   */
  freeform?: boolean
}

export type NoticeAttachment =
  | { kind: 'image'; name: string; mime: 'image/png' | 'image/jpeg' | 'image/webp'; data: Uint8Array }
  | { kind: 'text'; name: string; text: string }

/** What an adapter passes to `options.notice`. */
export type RunNotice = {
  key: string
  /** Tells apart repeated notices of one key in a run, for example a team name. ≤ 100 characters. */
  instance?: string
  /** Defaults to the declared level. */
  level?: NoticeLevel
  title: string
  body: string
  fields?: Record<string, string | number | boolean>
  attachments?: NoticeAttachment[]
}

/** Where a notice came from. Names are snapshots taken when it was raised. */
export type NoticeContext = {
  adapter?: string
  runId?: string; runName?: string
  scriptId?: string; scriptName?: string
  accountId?: string; accountName?: string
  queueId?: string; queueName?: string
  workflowId?: string; workflowRunId?: string
}

/** What any source hands to the notification center. */
export type NoticeInput = {
  source: string          // 'host', an adapter id or a plugin id
  key: string
  /** Inbox entry id (§2.5). Defaults to `<runId>:<kind>:<instance>` with a run in the context, otherwise a random one. */
  id?: string
  instance?: string
  level?: NoticeLevel
  title: string
  body: string
  fields?: Record<string, string | number | boolean>
  sections?: ResultSection[]                 // run results only
  attachments?: NoticeAttachment[]
  context?: NoticeContext
  time?: string
}
```

限制写在 `contractLimits`（server/adapter-contract.ts）里，由 `normalizeNotice` 统一校验。执行器在运行中通知进入宿主时校验一次，通知中心在每条通知存进收件箱之前（无论来自运行、插件的发射器还是宿主自己）再校验一次，不合格的整条拒绝：

| 项 | 上限 |
|---|---|
| `title` | 200 字符，不能为空 |
| `body` | 2000 字符，不能为空（宿主自己生成的正文不受此限，可以为空：运行结束、队列汇总等） |
| `instance` | 100 字符 |
| `fields` | 20 项，键 ≤ 40 字符，值 ≤ 200 字符 |
| 附件 | ≤ 4 个；图片 ≤ 2 MiB；文本 ≤ 64 KiB；单条通知合计 ≤ 4 MiB；`name` ≤ 100 字符，不得含路径分隔符 |
| 每次运行 | 10 条（`noticesPerRun`），具体种类和通用消息合计 |
| 通用消息 | 每个来源最多声明一个；每个来源每分钟最多推送 5 条（`freeformPerMinute`），超出的只存不推 |
| `context` | 只保留 §2.2 列出的键，值必须是文本，各 ≤ 200 字符 |
| `sections` | 只有宿主的运行结果可以带 |

宿主生成的通知超长时，标题和 `instance` 被截到上限，而不是整条拒绝。

### 2.3 专项怎么用

```ts
// server/adapters.ts
export type AdapterSpec = {
  // ...
  /** Every notice this adapter raises, see docs/contracts/notifications.md. */
  notices?: NoticeSpec[]
}

// adapter code
options.notice?.({ key: 'six-star', title: '喜报：公招出六星', body: '本次自动代理的公开招募出现了六星干员。' })
```

内容不固定的消息用通用消息种类：

```ts
notices: [{ key: 'message', title: 'MAA 消息', level: 'info', freeform: true }]
options.notice?.({ key: 'message', title: '基建提醒', body: '有干员心情过低。' })
```

- `adapterFeature` 在注册时校验 `notices`（key 格式、不重复、级别合法，通用消息最多一个且不带 `enabled`、`account`），并在 `mas.notifications` 存在时把它们登记为来源 `spec.id` 的目录。
- `adapterFeature` 包装 `options.notice`，依次完成：
  1. 查目录，未声明的 key 丢弃，并记一行"运行中通知未声明，已忽略：<key>"。
  2. 补默认级别。
  3. 用本次运行的 `Redactor` 处理标题、正文、字段和文本附件。打码用的 `******` 可能比被替换的值长，所以标题、正文、`instance` 脱敏后再截到 §2.2 的上限。
  4. 通用消息没有写 `instance` 时，用脱敏后的标题、正文和字段算出一个摘要补上。这样内容不同的消息都能发出，失败重试再次发出的相同内容只算一条。只有附件不同的消息要自己写 `instance`。
  5. 改写成带前缀的 `key`（`maa:six-star`）后交给宿主。
- 执行器（server/execution.ts）收到的 `notice` 只接受带前缀的 key，并检查来源是 `host` 或本次运行的专项。宿主自己在运行中发的通知（配置未能还原、账号前后脚本失败）直接用带前缀的 key 调用未包装的 `notice`。
- `adapterFeature` 的运行包装在 `spec.run` 抛出时，用同一个 `Redactor` 处理错误信息后再抛出（`maskedError`）。这样 `run.error` 进入收件箱和渠道之前就已经脱敏：
  - 信息里没有要打码的内容时，原样抛出。
  - 能改写 `message` 时改写同一个对象，错误类型保持不变（如 `NonRetryableError`）。
  - `message` 只读（如 `AbortSignal.timeout` 抛出的 `DOMException`），或抛出的不是 `Error`（如字符串）时，抛出新的 `Error`：信息是打码后的文本，`cause` 是原错误，并带上原错误的 `retryable`。
- `RunResult.notify: 'suppress'` 保留：运行结束通知照常进收件箱，但不往外推送。

### 2.4 宿主自带的种类（来源 `host`）

| kind | 名称 | 级别 | 来自 |
|---|---|---|---|
| `host:run.finished` | 运行结束 | 按结果：`error`（运行出错，或 `outcome: 'failed'`）、`warning`（`incomplete`）、`info`（已取消）、`success`（其余） | `mas/run-finished`，正文、字段、`sections` 由 digest 生成；`error` 时附上运行日志末尾 64 KiB 以内的完整行，作为文本附件 |
| `host:queue.finished` | 队列结束汇总 | 有失败为 `error`，有未做完为 `warning`，全部取消为 `info`，否则 `success` | `mas/queue-finished` |
| `host:queue.script-failed` | 队列前后脚本失败 | `error` | `mas/queue-script-failed` |
| `host:user-script` | 账号前后脚本失败 | `error` | execution.ts，`instance` 为「任务前脚本」或「任务后脚本」 |
| `host:managed-files-restore` | 脚本配置未能还原 | `error` | adapters.ts（C1） |
| `host:workflow` | 工作流通知 | `info`，积木上选了级别时用所选的 | 工作流节点 `notification-center:send`，标题、正文截到 §2.2 的上限 |
| `general:push` | 推送日志 | `info` | 通用脚本（宿主内置专项 `general` 声明），`instance` 为命中行的前 100 字 |

`host:run.finished` 的账号默认值为开（对应原版"发送统计信息"），其余宿主种类的默认值按 §2.1 规则。

`run.finished`、`user-script`、`managed-files-restore` 是"运行级"宿主种类（`hostRunKeys`，server/notifications/types.ts）：账号表单的「通知内容」和托管表单的「通知」分组在本专项的种类之后列出它们。队列级和工作流的种类不属于某一次运行，不出现在这两个表单上。

### 2.5 收件箱（server/notifications/inbox.ts，新）

```ts
export type DeliveryStatus = 'pending' | 'sent' | 'submitted' | 'skipped' | 'failed'
export type Delivery = {
  channel: string
  /** Shared fan-out, an account's own recipient, or a recipient named by a workflow. */
  route: 'shared' | 'account' | 'direct'
  /** Shown to users. Account routes show the field label, never the revealed value. */
  label: string
  /** Direct routes only: the non-secret recipient typed into the workflow, kept for retries. */
  recipient?: string
  status: DeliveryStatus
  error?: string
  attempts: number
  at: string
}
export type AttachmentRef = { id: string; kind: 'image' | 'text'; name: string; mime: string; bytes: number }
export type InboxEntry = {
  id: string
  kind: string; source: string; key: string; instance?: string
  /** Raised under the source's freeform kind. Kept so a retry obeys the switch even while the plugin is disabled. */
  freeform?: boolean
  level: NoticeLevel
  title: string; body: string
  fields?: Record<string, string | number | boolean>
  sections?: ResultSection[]
  attachments?: AttachmentRef[]
  context: NoticeContext
  time: string
  /** Read in the notification center, shared by every administrator. */
  read: boolean
  /** Login accounts that read it on「我的通知」(§2.5.1), independent of `read`. */
  readBy?: string[]
  /** Set while any delivery has failed; cleared once a retry succeeds. */
  failed: boolean
  deliveries: Delivery[]
}
```

- **存储**：数据库集合 `notification-inbox`，通过 `mas.database`（`MasDatabase`）读写，用 `registerModel` 登记模型并以 schema 校验这些字段：`time`、`level`、`kind`、`source`、`read`、`failed`、`scriptId`、`accountId`，其中 `context` 的 id 平铺到条目顶层，便于查询。附件文件放在 `<dataDir>/notifications/<条目目录>/<附件 id>`，条目目录是条目 id 的 SHA-256 前 32 位（id 含 `:` 等不能用作文件名的字符），数据库里只存 `AttachmentRef`。
- **确定的 id**：
  - 运行中通知：`<runId>:<kind>:<instance ?? ''>`
  - 运行结束：`<runId>:finished`
  - 队列结束：`<queueId>:<started>`
  - 前后脚本失败：`<queueId>:<label>:<time>`
  - 社区签到汇总：由插件在 `NoticeInput.id` 给出
  - 插件经发射器发出、没有给 `id` 和 `instance` 的通用消息：随机，带 `runId` 时也一样，所以每条都会保存
  - 工作流：`workflow:<runId>:<随机后缀>`

  写入时如果 id 已存在，就忽略这一条，不重复分发。
- **先存后发**：条目写入时，所有投递都是 `pending`。发送完成后逐条回写状态并刷新 `failed`，然后 `publish()`。宿主启动时，把开始时间（`Delivery.at`）早于本次启动的残留 `pending` 改为 `failed`（「发送中断」），这些投递可以重试；启动之后新开始的投递正在发送，不受影响。
- **重试**：动作 `notification-center.retry { id, index? }` 重新发送失败的投递（`index` 省略时重发全部失败项），`attempts` 加 1。要重发哪些投递在条目锁内选定并改为 `pending`，所以同时点两次重试（单条和「全部重试」、两个标签页）不会重复发送；已经没有失败项时报「没有可重试的投递」。账号路由在重试时重新读取账号当前的接收方并解密，不保存明文。直接路由使用保存的 `recipient`。渠道已停用时回写 `failed`（「通知渠道未启用」）。通用消息在推送规则里关闭后不能重试，即使声明它的插件已经停用。重试由管理员操作，不计入限频。
- **不自动清理**（与运行历史一致）。用户手动清理：动作 `notification-center.clear { scope: 'read' | 'all', confirmed: true }`，以及 `notification-center.remove { id }`，附件目录随条目一起删除。
- **已读**：`notification-center.read { ids?: string[]; all?: boolean; read: boolean }`。
- **查询**：
  - `notification-center.list`：分页，最新在前，`limit` ≤ 200。筛选条件有 `levels[]`、`source`、`kind`、`scriptId`、`accountId`、`unread`、`failed`、`from`、`before`、`text`（匹配标题和正文）。只返回列表需要的字段，不含 `sections`、`deliveries` 详情。
  - `notification-center.get { id }`：返回完整条目。
  - `notification-center.unread`：返回 `{ unread, failed }`。
  - `notification-center.filters`：返回出现过的来源、种类、托管、账号，加上目录里登记的来源和种类（附名称）。
  - `notification-center.rules`：规则页的数据，返回 `{ rules, kinds, channels, defaultRoute, cooldownMax, template: { limits, placeholders }, stale: { kinds, channels } }`。`kinds` 是 `kinds()` 的目录，`channels` 是 `channels()` 里参与共享分发的渠道（`shared` 不为 `false`），`cooldownMax` 是冷却时间上限（分钟），`template` 给出模板的长度上限和占位符（§2.7），`stale` 列出规则里已经没有对应种类或渠道的键。
  - `notification-center.rules.preview { channel, template }`：用一条示例通知渲染还没有保存的模板，返回 `{ title, text, markdown? }`。模板无效时报错。不保存，也不发送。
- **规则与测试动作**（规则页使用）：
  - `notification-center.rules.save { rules }`：校验整份规则（种类必须是 `<来源>:<key>`、开关为布尔，渠道规则四项齐全、`overrides` 只能是 `always` / `never`，`template` 可以省略，写了就按 §2.7 校验；冷却时间是 0 到 `cooldownMax` 的整数，0 等于不写）后保存。当前不存在的种类和渠道的旧键原样保留，提交里的同名键覆盖它们（§2.6 末尾）。返回保存后的规则。
  - `notification-center.rules.prune`：删除不存在的种类和渠道的键，包括冷却时间和各渠道 `overrides` 里的失效种类。返回保存后的规则。
  - `notification-center.test { channel, recipient? }`：调用 `test(channel, recipient)`，返回 `{ 状态 }`。
- **附件下载**：`ui.download(ctx, 'notification-attachment', …)`，参数是 `id` 和 `attachment`。
- **权限**：本节的查询、动作和下载，以及通知中心、推送规则两个页面，都只对 4 级及以上开放。其他用户通过下面的「我的通知」查看自己账号的通知。

#### 2.5.1 我的通知（server/notifications/my-notices.ts）

用户在独立的页面「我的通知」查看自己账号的通知。它与通知中心读同一份收件箱，但查询、动作和下载各自独立，管理接口的等级不因此放宽。

- **范围**：只包含 `context.accountId` 是当前登录账号可以访问的游戏账号的通知（判断方式见 [access.md](access.md) §2.1、§2.3，每次请求重新判断）。不属于任何账号的通知（队列汇总、队列前后脚本、工作流通知、没有写 `accountId` 的插件通知）不出现。账号删除后，它的旧通知只在通知中心能看到。3 级能访问全部账号，所以能看到全部账号的通知。
- **内容**：与发给该账号接收方的内容相同，包括标题、正文、字段、`sections` 和附件。投递结果只给出账号自己接收方（`route: 'account'`）的渠道和字段名称、状态、次数和时间，不含失败原因、共享渠道和指定渠道的投递。因此写了 `accountId` 的通知，正文要按「账号的主人会看到」来写。
- **已读**：按登录账号分别记录在 `InboxEntry.readBy`，与通知中心的 `read` 互不影响。
- **只读**：用户不能删除、清空或重试。管理员删除或清空后，「我的通知」里也不再有这一条。
- **接口**（等级 2，管理员可以按登录账号隐藏这个页面，隐藏后接口一并拒绝）：
  - `my-notifications.list`：参数同 `notification-center.list`，不接受 `failed`。
  - `my-notifications.get { id }`：不存在和无权访问返回同样的「通知不存在」。
  - `my-notifications.unread`：返回 `{ unread }`。
  - `my-notifications.filters`：只列出范围内的通知出现过的来源、种类、托管和账号。
  - 动作 `my-notifications.read { ids?: string[]; all?: boolean; read: boolean }`：只改自己的已读状态，范围外的 id 忽略。
  - 下载 `my-notification-attachment`，参数同 `notification-attachment`。

### 2.6 规则（用户级设置）

```ts
// server/notifications/rules.ts (new); saved in the notification-center store, collection 'notification-rules', id 'rules'
export type ChannelRoute = {
  enabled: boolean
  /** Lowest level pushed. 'error' and 'warning' replace "failure only". */
  minLevel: NoticeLevel
  /** Per kind: push whatever the level ('always') or never ('never'). Missing means "by level". */
  overrides: Record<string, 'always' | 'never'>
  /** Within a queue, skip per-account `host:run.finished` and rely on `host:queue.finished`. */
  queueDigest: boolean
  /** Title and body of everything this channel sends by the rules or to an account (§2.7). Missing means the default text. */
  template?: { title?: string; body?: string }
}
export type NotificationRules = {
  /** Global switch per kind for shared channels (every route for freeform kinds). Missing means the catalog default. */
  kinds: Record<string, boolean>
  /** Missing means { enabled: true, minLevel: 'info', overrides: {}, queueDigest: false }. */
  channels: Record<string, ChannelRoute>
  /** Minutes per kind in which the same notice is pushed once to each channel. Missing means no cooldown. */
  cooldowns: Record<string, number>
}

// server/execution.ts
export type Script = Row & { /* ... */ notify?: ScriptNotify }
export type ScriptNotify = {
  /** Per-kind override for this 托管: true forces on, false mutes on every route. */
  kinds?: Record<string, boolean>
}
export type Account = Row & { /* ... */ notify?: AccountNotify }
export type AccountNotify = {
  enabled: boolean
  /** Kinds sent to this account's recipients. Missing means each kind's `account` default; an empty list means none. */
  kinds?: string[]
  /** Recipient per channel id, as declared by `NotificationChannel.recipient`. Secret ones are sealed (C5). */
  to: Record<string, string | SealedField>
}
```

一条通知的去向按下面的顺序决定（`server/notifications/rules.ts` 里的纯函数 `routeNotice`）：

0. **通用消息的总开关**：种类声明了 `freeform`，且 `rules.kinds[kind] === false` 时，只进收件箱，不推送，后面几步都不再判断。
1. **托管覆盖**：通知属于某个托管，且 `script.notify.kinds[kind] === false` 时，只进收件箱，不推送。为 `true` 时视为全局开启。
2. **共享渠道**：该种类全局开启（`rules.kinds[kind] ?? spec.enabled ?? true`，或被托管强制开启）时，逐个渠道判断，全部满足才推送：
   - 渠道已注册、没有声明 `shared: false`（§2.8），且 `route.enabled`；
   - `overrides[kind] !== 'never'`；
   - `overrides[kind] === 'always'`，或者级别不低于 `minLevel`；
   - 如果 `queueDigest` 为真，这条通知不能是队列中某个账号的 `host:run.finished`（`context.queueId` 已设置；运行记录新增 `Run.queueId`，取自队列运行的快照）。
3. **账号接收方**：通知带 `accountId`，账号 `notify.enabled` 为真，且种类在 `notify.kinds` 中（缺省时取 `spec.account ?? spec.enabled ?? true`，通用消息缺省为不发）。保存账号时，选中的种类恰好等于当前的默认集合就不写 `kinds`，这样以后新声明、默认发给账号的种类也会发给这个账号；清空选择则保存为空数组，表示什么都不发。满足这些条件时，对 `notify.to` 中每个已注册、声明了 `recipient` 的渠道，用解密后的接收方再发一次。这一步不受共享渠道的 `enabled`、`minLevel` 和 `overrides` 影响（与原版个人通知一致），但仍受第 1 步约束。
4. **工作流节点**：只发到节点选定的那个渠道，忽略规则，在收件箱记为 `direct`。

路由之后先判断**冷却**。`rules.cooldowns[kind]` 是这个种类的冷却时间，单位分钟，最长 7 天，缺省不限制。冷却时间内，相同的通知在每个渠道只推送一次，后面的照常保存，对应的投递记为 `skipped` 并写明原因，不能重试：

- **相同**指种类、级别、托管、账号和 `instance` 都相同。没有托管的通知还要队列相同。通用消息没有 `instance` 时，标题和正文也要相同。所以同一个账号从失败变为成功时仍会推送。
- 每个渠道分别判断，共享渠道和账号接收方也分别判断。上一次在某个渠道发送失败，不影响这个渠道再次推送。正在发送的算已经推送。
- 从上一条实际推送的通知算起，被冷却的通知不会延长冷却时间。
- 依据是收件箱里的条目，重启宿主后仍然有效。管理员删除或清空条目后，对应的冷却随之结束。
- 工作流节点和测试发送不受冷却限制。

然后，通用消息还要过限频：同一来源在 60 秒内已经推送过 5 条时，这一条照常保存，各投递记为 `skipped` 并写明原因，不能重试。只有本来会推送到至少一个渠道的消息才计数，一条消息发到几个渠道都算一条；已经关闭、`deliver: false`、id 重复和全部渠道都在冷却中的不计数。计数保存在内存里，按来源累计：同一专项同时运行的多个账号共用额度，重新加载插件不会清零，重启宿主会清零。

对应原版的设置：

| 原版 | 现在 |
|---|---|
| 推送时机：不推送 | 关闭 `host:run.finished` |
| 推送时机：仅失败时 | 渠道 `minLevel: 'warning'` |
| 发送六星喜报 | 种类 `maa:six-star` 的开关，或在"仅失败"的渠道上设为 `always` |
| 个人通知的各项开关 | 账号的 `notify.enabled` 与 `notify.kinds` |

保存规则时，宿主保留已经不存在的种类和渠道键：插件可能只是暂时停用。用户在规则页点「清理失效项」时才删除。

### 2.7 渲染

宿主按渠道能力为每个渠道渲染一份 `OutgoingNotification`：

- `text`：纯文本。依次是正文、字段（`键：值` 每行一项）、`sections`（`【标题】` 加行，与 `describeResult` 共用实现），最后一行是上下文（`托管 · 账号`）。
- `markdown`：只给 `format: 'markdown'` 的渠道。字段用列表，节标题加粗。
- 超过 `maxTitle` / `maxBody` 时截断，正文末尾加「…（内容过长，完整内容见 AUTO-MASC 通知中心）」。
- 图片附件只交给 `images: true` 的渠道，文本附件（如运行日志）的内容只交给 `texts: true` 的渠道，其余渠道只收到附件的名称和大小。文本附件在存入收件箱前已经脱敏。是否真正发出由渠道的配置决定。
- `path` 是这条通知在通知中心的地址（`/notification-center?id=<条目 id>`），供桌面通知点击后打开。发给账号接收方的通知和测试通知没有 `path`：账号的主人不一定能打开通知中心。

**模板**：每个参与共享分发的渠道可以在推送规则里设一份模板（`ChannelRoute.template`），改写标题和正文。它用于共享分发、账号接收方和测试通知。工作流节点的内容由用户自己写，不套模板。

- 占位符：`{title}` 标题、`{content}` 不用模板时的完整内容、`{body}` 正文、`{fields}` 全部字段、`{sections}` 全部分节、`{field:名称}` 指定名称的字段、`{level}` 级别、`{kind}` 种类、`{source}` 来源、`{script}` 托管、`{account}` 账号、`{queue}` 队列、`{datetime}` 日期和时间、`{date}` 日期、`{time}` 时间。清单只有 `templatePlaceholders`（server/notifications/template.ts）一份，规则页从接口取得。
- 只做一次替换，不执行表达式，替换进来的内容不会再当作占位符。通知没有对应内容时替换为空；一行只由占位符组成且全部为空时，去掉这一行。
- 标题模板最长 200 字，正文模板最长 4000 字。不存在的占位符在保存时报错。不符合占位符格式的花括号原样保留。
- 标题或正文留空，或者替换后为空时，使用默认内容。
- `markdown` 渠道的 `{content}`、`{fields}`、`{sections}` 使用 Markdown 格式。
- 先套模板再截断。`body`、`fields` 和 `sections` 仍是通知原来的内容。

### 2.8 渠道接口（server/notifications/service.ts、channel.ts）

```ts
export type DeliveryOutcome = 'sent' | 'submitted' | 'skipped'
export type ChannelCapabilities = {
  format: 'text' | 'markdown'
  images?: boolean
  /** Takes the content of text attachments (run logs). */
  texts?: boolean
  /** Characters; the host cuts longer content. */
  maxTitle?: number
  maxBody?: number
}
/** One recipient string the channel understands, used for account recipients, workflow nodes and test sends. */
export type ChannelRecipient = {
  label: string; hint?: string; placeholder?: string
  /** Sealed on accounts (C5) and never accepted from workflows. */
  secret?: boolean
  pattern?: string; patternHint?: string
  /** Option source name when the recipient is picked from a list, e.g. webhook targets. */
  source?: string
}
export type OutgoingNotification = {
  id: string; kind: string; source: string; level: NoticeLevel
  /** Names of the kind and the source for display. */
  kindTitle: string; sourceLabel: string
  /** After the channel's template (§2.7). */
  title: string; text: string; markdown?: string
  /** The notice's own body, without fields, sections and context, and before any template. */
  body: string
  fields?: Record<string, string | number | boolean>
  sections?: ResultSection[]
  context: NoticeContext
  images: { name: string; mime: string; data: Uint8Array }[]
  /** Credentials of the run are already redacted. */
  texts: { name: string; text: string }[]
  /** Every attachment of the notice, described only; contents reach `images` and `texts` on channels that take them. */
  attachments: { name: string; kind: 'image' | 'text'; mime: string; bytes: number }[]
  time: string
  /** Console address of this notice in the notification center. Missing on tests and account recipients. */
  path?: string
  /** A test send from the rules page. */
  test?: boolean
}
export interface NotificationChannel {
  id: string
  label: string
  capabilities: ChannelCapabilities
  recipient?: ChannelRecipient
  /** `false`: only sends to a named recipient or for a workflow. It has no column in the rules and takes no shared notices. */
  shared?: boolean
  /** Why the channel cannot send now (missing settings, wrong platform). Shown on the rules page; deliveries fail with it. */
  unavailable?(): string | undefined
  /** Without `recipient` the channel sends to its own configured destination. */
  send(message: OutgoingNotification, context: { signal: AbortSignal; recipient?: string }): Promise<DeliveryOutcome>
}

/** A notice of the source a catalog belongs to: `source` is filled in, `sections` are for host run results only. */
export type SourceNotice = Omit<NoticeInput, 'source' | 'sections'>
export type NoticeEmitter = {
  /** Stores, routes and delivers. `deliver: false` stores it without pushing. Returns the inbox entry id. */
  emit(notice: SourceNotice, options?: { deliver?: boolean }): Promise<string>
}

export class NotificationService {
  /** Registers in the plugin's scope. Returns a function that removes the channel earlier. */
  register(ctx: Context, channel: NotificationChannel): () => Promise<void>
  /**
   * Notice kinds of a source that is not an adapter (adapters declare `AdapterSpec.notices`). `label` names the source on the
   * rules page and in the inbox filters. Returns the emitter of this source: only its cataloged kinds, only while registered.
   * The host sets `adapter` for `AdapterSpec.notices`: those kinds are offered on that adapter's forms only.
   */
  catalog(ctx: Context, source: string, specs: NoticeSpec[], options?: { label?: string; adapter?: boolean }): NoticeEmitter
  /** A test send; not stored. `recipient` may be a secret one since nothing keeps it. */
  test(channel: string, recipient?: string): Promise<{ 状态: string }>
  /** Sends the failed deliveries of an entry again: `index` alone, or every failed one. */
  retry(id: string, index?: number): Promise<{ retried: number; failed: number }>
  channels(): ChannelInfo[]     // id, label, capabilities, recipient, shared, unavailable, last delivery
  /** What a channel would send for a sample notice with this template. */
  preview(channel: string, template?: NoticeTemplate): { title: string; text: string; markdown?: string }
  kinds(): CatalogEntry[]       // kind, source, NoticeSpec fields, source label
  /** Account form fields: enable switch, kinds, one recipient field per channel (key `notifyTo.<channel id>`). */
  accountFields(adapter: string): Field[]
  /** 托管 form fields: one select per kind of this adapter and the run-level host kinds (key `notice.<kind>`). */
  scriptFields(adapter: string): Field[]
  watch(listener: () => void): () => void
  rules(): NotificationRules
  saveRules(rules: NotificationRules): void
}

/** The host's own access (server/notifications/service.ts, not exported through the SDK). */
export function hostNotices(service: NotificationService): {
  /** Any cataloged source; run results may carry `sections` and a longer body. `deliver: false` is `notify: 'suppress'`. */
  emit(notice: NoticeInput, options?: { deliver?: boolean }): Promise<string>
  /** One channel only, ignoring rules; recorded as a direct delivery. Secret recipients are refused. */
  sendTo(channel: string, notice: NoticeInput, recipient?: string): Promise<DeliveryOutcome>
}
```

- **谁能发通知**：服务上没有公开的 `emit`。插件只能用 `catalog()` 返回的发射器，它固定了来源，只接受自己登记的 key，插件停用后不再可用；因此插件发不出 `host:*` 或别的来源的通知，也就无法借用别的种类把通知发到某个账号的接收方。专项的运行中通知走 `options.notice`（§2.3）。宿主自己（运行结束、运行中通知、队列汇总、工作流节点）通过 `hostNotices(service)`。

- `NotificationError`、`deliveryError` 保留。渠道抛出 `NotificationError` 时，错误信息原样进入收件箱。
- 发送超时仍是 30 秒。渠道注销时会中止正在进行的发送：`send` 因此失败的投递记为 `failed`（「通知渠道已停用」）；`send` 已经成功返回的投递按实际结果记录，即使渠道随即停用，以免重试时重复发送。
- **一个插件多个渠道**：插件按用户的配置提供多个目标，而且各目标应该有自己的推送规则时，为每个目标注册一个渠道，id 写成 `<插件渠道 id>.<目标 id>`，随目标增删和启停调用 `register` 及其返回的注销函数。账号接收方、工作流和测试仍共用一个声明了 `recipient` 的渠道，它设 `shared: false`，避免同一条通知发两次。`label` 可以是 getter，改名不必重新注册。参考实现是 Webhook 插件（§2.10）。
- `unavailable()` 只在渠道完全无法发送时返回原因（缺少配置、平台不支持）。每次发送前都会检查，包括账号接收方、工作流和测试，所以它不能依赖只影响共享分发的设置；"共享分发没有可用目标"应由 `send` 在没有 `recipient` 时返回 `'skipped'`。
- **SDK 帮助函数**（server/notifications/channel.ts，SDK 入口 `@auto-mas/plugin-sdk/server/notifications/channel`）：
  - `channelFeature`：创建只有一个渠道的插件。它会：
    - 注册渠道，并把 `available(config)` 转成 `unavailable()`；
    - 在设置的「通知」分组里登记该插件的 `plugin-config`；
    - 不再登记测试动作，测试统一在规则页进行。
  - 原 `channel.ts` 里的 `httpAddress`、`postJson`、`NotificationHttpError`、`notificationJson`、`jsonObject`。
  - 新增 `splitText(text, limit)`，按换行优先分段。
  - `templateValues(message, message.text)`、`parseJsonTemplate(text)`、`fillJsonTemplate(template, values)`：渠道自己的 JSON 模板，占位符与 §2.7 相同。只替换字符串值，替换后的内容不会改变 JSON 结构。
  - 删除 `eventFields` 和 `notificationText`，渠道改用 `message.text`。
- **账号表单**：「单独通知」分组的字段由 `accountFields(adapter)` 生成：
  - `notifyEnabled`：布尔。
  - `notifyKinds`：多选，选项是本专项和宿主的运行级种类（`hostRunKeys`），再加上非专项插件（如游戏社区）的通用消息，默认值取各自的 `account` 默认，通用消息默认不选。非专项插件的消息要在 `context.accountId` 写明账号，才会发给该账号的接收方。保存规则见 §2.6 第 3 步。
  - 每个声明了 `recipient` 的渠道一个 `notifyTo.<渠道 id>`：`secret` 的渠道生成 `password` 字段，`source` 的渠道生成 `select` 字段，其余生成文本字段，带上 `pattern`。

  script-manager 保存时：
  - 用 `FieldSecrets.seal` 密封密码类接收方，上下文是 `field-secret:account:<账号 id>:notifyTo.<渠道 id>`。
  - 复制账号时用 `rebind` 重新密封。
  - 服务不存在时保留原值不动。
- **托管表单**：新增「通知」分组（默认折叠），每个种类一个下拉框：跟随全局 / 开启 / 关闭（值为 `follow` / `on` / `off`，Element Plus 把空字符串当作未选择，所以「跟随」不用 `''`；保存时 `''` 也按跟随处理）。保存为 `Script.notify.kinds`。
- **工作流节点** `notification-center:send`：
  - 配置是 `{ channel, target?, level? }`。`level` 是 `info`、`success`、`warning`、`error` 之一，缺省为 `info`。
  - 只有声明了非 `secret` 的 `recipient` 的渠道才提供 `target` 字段，标签取 `recipient.label`。
  - 节点调用 `hostNotices(service).sendTo`，种类为 `host:workflow`，级别取 `level`，标题、正文截到 §2.2 的上限。
  - 发送前先问工作流插件是否放行这个级别（`WorkflowNodeRegistry.allowsNotice`，见[工作流节点契约](../workflow-node-contract.md)的「通知级别」）。不放行时不调用 `sendTo`，不进收件箱，节点输出 `false`。

### 2.9 界面

- **通知中心**（`/notification-center`，页面 id `notification-inbox`，视图 `builtin:notifications`，`layout: 'full'`，导航图标 `notifications`）：
  - 画布铺满内容区：按天分组的通知列表，未读加粗，级别用色条和图标表示，并显示来源与托管、账号的标签和投递状态小结。
  - 点开一条展开详情：正文、字段、`sections` 表格、附件（文本附件可以预览和下载，图片显示缩略图）、逐渠道投递结果（失败的显示原因和「重试」按钮），以及跳到运行详情（`/history/run/<runId>`）的链接。展开即标为已读。
  - 地址带 `?id=<条目 id>` 时展开并滚动到这一条。它不在当前列表里时，单独显示在列表顶部。条目已删除时提示「通知不存在」。
  - 点击桌面通知会打开这个地址：桌面端让已经打开的窗口跳转，当前页面有未保存的修改时先询问；没有窗口时新开一个。桌面端只接受本控制台的站内地址。
  - 顶部操作：全部标为已读、只看未读、清空（下拉选"已读的 / 全部"，带确认）、切换右侧栏。
  - **右侧栏默认收起**：级别、来源、种类、托管、账号、时间范围、仅投递失败、文本搜索。
- **我的通知**（`/my-notifications`，页面 id `my-notifications`，等级 2）：与通知中心共用视图 `builtin:notifications`，去掉清空、删除、重试、「仅投递失败」和推送规则。能打开通知中心的人访问这个地址时，直接显示通知中心，导航里也只列通知中心。
- **推送规则**（`/notification-center/rules`，视图 `builtin:notification-rules`，两页用 `Page.tabs` 切换）：
  - 画布是矩阵：行是种类（按来源分组，每行带全局开关和冷却时间），列是参与共享分发的渠道。通用消息的行带「通用消息」标记，并说明关闭后任何渠道都不推送。
  - 列头显示渠道名、可用状态、启用开关、最低级别、"队列内只发汇总"、「测试」和「模板」按钮。「模板」打开弹层，可以插入占位符并预览示例通知，确定后随规则一起保存。测试按钮打开弹层，可以填一个临时接收方（不保存）。
  - 单元格三态：按级别 / 总是 / 从不。
  - 右侧栏默认收起：说明、清理失效项。
- **铃铛**：`App.vue` 顶栏在 `connection` 状态点旁加一个铃铛按钮。页面列表里有 `notification-inbox` 时指向通知中心，徽标取 `notification-center.unread`；没有它但有 `my-notifications` 时指向「我的通知」，徽标取 `my-notifications.unread`；两者都没有时不显示。页面刷新时一并刷新：收到 `changed` 事件时，以及非管理员的定时刷新（[访问契约](access.md) §2.10）。账号的通知存入后，宿主通知能访问该账号的登录账号。
- **设置 →「通知」**：只保留各渠道插件的 `plugin-config`，外加一张 `choices` 卡片，链接到通知中心和推送规则。原来的"通知渠道"状态表移到规则页的列头。
- 旧的 `/notifications`、`/settings/notifications` 别名保持指向设置页（server/app.test.ts:54 依赖它）。

### 2.10 Webhook 载荷

每个启用的 Webhook 目标是一个独立的渠道 `notifications.<目标 id>`，在推送规则里有自己的一列，可以收不同级别和种类的通知。渠道 `notifications` 不参与共享分发，供账号接收方、工作流和测试使用，按目标 id 发送；工作流没有指定目标时发给全部启用的目标。

默认 POST 一份 JSON：

```ts
{ version: 2, id, kind, source, level, title, text, fields?, sections?, context, time, test?: true,
  attachments?: { name, kind, mime, bytes }[] }  // metadata of every attachment (image and text), never the bytes
```

`attachments` 取自 `OutgoingNotification.attachments`，所以 Webhook 不需要声明 `images` 或 `texts`。

旧的 `payload.type` 不再发送。

目标可以填写自己的 JSON 模板代替这份内容，用来对接要求固定格式的服务。模板是一份 JSON 对象或数组，字符串里可以使用 §2.7 的占位符，保存时校验。`{title}` 和 `{content}` 是套用渠道模板之后的标题和内容。模板不加密保存，不能写入密钥。

### 2.11 可声明的例外

| kind | 含义 | 要求 | 当前用例 |
|---|---|---|---|
| `notice.direct` | 专项在运行之外直接发通知（如后台服务、长期监视器），使用宿主交给它的发射器（§2.8），不经过 `options.notice` | 来源必须是专项 id，种类仍需在 `notices` 里声明；宿主不能替它脱敏，专项要自己保证不含凭据；`scope` 列出这样发出的 key | 无 |
| `notice.unredacted-image` | 发送的图片附件可能含账号信息（如游戏内截图带 UID） | `summary` 写清画面内容；宿主在收件箱里标注"可能含账号信息"，默认不发给共享渠道（相当于该种类的所有共享渠道都设为 `never`，用户可以改），只发给账号自己的接收方 | 无 |

两种例外目前都没有用例，宿主尚未实现对应的处理；出现第一个用例时一并实现。按 §2.8 的发射器设计，`notice.direct` 的实现方式是：`adapterFeature` 只在声明了该例外时把 `catalog` 返回的发射器交给专项，并只放行 `scope` 里的 key；未声明时专项拿不到发射器。`notice.unredacted-image` 需要实现标注和默认 `never`。

渠道插件和非专项插件（游戏社区）不是专项，不使用例外：它们分别通过 `register`、`catalog` 返回的发射器使用契约。

## 3. 迁移计划

不做数据迁移，也不留兼容层：

- 账号的 `notifyEnabled / notifyEmail / notifyServerChan / notifyWebhook` 和渠道配置里的 `task / community / failureOnly` 直接作废，用户在新表单里重新填写一次。
- Webhook 目标上的 `failureOnly`、`community` 一并作废。
- 旧的 `notification-channel-results` 集合保留，用作规则页的"最近发送"。

### 3.1 宿主

| 范围 | 改动 |
|---|---|
| server/notifications/types.ts（新） | §2.2 的类型；`noticeKey` 格式校验 |
| server/notifications/rules.ts（新） | `ChannelRoute`、`NotificationRules`、`routeNotice` 纯函数（§2.6） |
| server/notifications/template.ts（新） | §2.7 的模板：占位符、校验、替换，以及渠道用的 JSON 模板 |
| server/notifications/inbox.ts（新） | `InboxEntry`、`Delivery`、存取、附件文件、启动时把 `pending` 改为 `failed` |
| server/notifications/inbox-input.ts（新） | 通知中心和「我的通知」共用的请求参数校验 |
| server/notifications/my-notices.ts（新） | §2.5.1 的页面、查询、动作和下载 |
| server/notifications/render.ts（新） | §2.7 的渲染与截断 |
| server/notifications/service.ts | 重写：§2.8 的 `NotificationService`、`catalog` 返回的发射器和 `hostNotices`；`prepare` 用 `normalizeNotice` 校验每条通知；删除 `Notification`、`NotificationType`、`routes`、`channels`、`failureOnly`、`routable`、`target`、内存去重表和 `mas/community-signed` 事件 |
| server/notifications/channel.ts（新） | `channelFeature` 与 HTTP 帮助函数（从插件的 `channel.ts` 收拢），加上 `splitText` |
| server/notifications/digest.ts | 改成生成 `NoticeInput`：`runNotice(run, script, account)`、`queueNotice(event)`、`scriptFailureNotice(event)`，负责算级别、加日志附件；删除 `accountRoutes` 和 `noticeNotification` |
| server/builtin-plugins/notification-center.ts | 重写：提供服务；监听 `mas/run-finished`、`mas/run-notice`、`mas/queue-finished`、`mas/queue-script-failed` 并经 `hostNotices(service).emit` 存入收件箱；登记宿主种类；工作流节点（§2.8）；页面、查询、动作、下载（§2.5、§2.9）；设置分组 |
| server/run-lifecycle.ts | `RunNotice` 换成新形状（从 types.ts 重新导出）；`RunNoticeEvent = RunNotice & { kind; source; runId; name; scriptId; accountId?; adapter; at }` |
| server/adapter-contract.ts | `normalizeNotice` 校验新形状与附件上限，`host` 选项放宽宿主自己生成的通知（§2.2）；`contractLimits` 增加附件、`instance`、字段上限 |
| server/adapters.ts | `AdapterSpec.notices`，注册时校验并登记目录；`withCredentials` 的 `notice` 包装（§2.3）；`spec.run` 抛错时用 `maskedError` 脱敏；`managed-files-restore` 改用 `host:` 前缀和 `body` |
| server/execution.ts | 只接受带前缀的 kind，按 `kind + instance` 去重；`user-script` 改为 `host:user-script` 加 `instance`；`Account` 删除四个 `notify*` 字段，新增 `notify?: AccountNotify`；`Script.notify?: ScriptNotify` |
| server/general-result.ts、adapters.ts 的 `general` | `general` 声明 `notices: [{ key: 'push', … }]`，推送改用 `key: 'push'`、`instance` |
| server/script-manager.ts | 删除 `sealServerChan` 和 `notify*` 字段的解析；按 `mas.notifications` 提供的字段解析、密封 `notify`；托管保存解析 `notice.<kind>` 到 `Script.notify.kinds`；`freshAccount` 对 `notify.to` 重新密封 |
| server/workspace.ts | 删除 `accountNotifyFields`；账号表单的「单独通知」和托管表单的「通知」分组改用服务给出的字段（服务不存在时不显示这两个分组）；`initial` 填 `notify` 的值，`markSaved` 标记已密封的接收方 |
| server/builtin-plugins/scheduler.ts、server/workflow-host-nodes.ts | 删除对 `accountNotifyFields` 的引用；`maskRecord` 遇到任何 `isSealed` 的值一律打码；`unmaskRecord` 保留草稿省略的已密封值（如 `notify.to` 里的接收方），不只是凭据字段名 |
| server/managed-files.ts | 不变（`ContractException.kind` 已包含 `notice`） |
| SDK | 新入口 `server/notifications/channel`（在 package.json 的 `exports` 登记）；`server/notifications/service` 导出新类型（`NoticeEmitter`、`SourceNotice`、`NotificationChannel`、`ChannelCapabilities`、`ChannelRecipient`、`OutgoingNotification`、`NoticeLevel`、`NoticeSpec`、`NoticeInput`、`NoticeAttachment`、`RunNotice` 等）；`server/run-lifecycle` 导出新的 `RunNotice`；版本升到 0.1.7 |
| server/desktop-host.ts、desktop/ | `DesktopHost.notify` 增加 `path`；主进程处理通知点击，经 `mas-desktop:navigate` 让控制台跳转（`window.masDesktop.onNavigate`） |
| 前端 | 新增 `web/plugin-pages/NotificationsPage.vue`、`NotificationRulesPage.vue`，在 `plugin-views.ts` 登记；`App.vue` 加铃铛；新文案进 `locale.ts` |
| 文档 | 本文；README.md 的 C4 行和 §4 第 3 条；`adapter-contract.md` 的 §4、§5 和"数据归属"改为指向本文 |

### 3.2 专项

| 专项 | 改动 |
|---|---|
| maa | 声明 `notices: [{ key: 'six-star', title: '公招出六星', level: 'success' }]`；两处发送改为 `body` |
| bettergi | 声明 `fatal`（error）、`party`（warning，`instance` 为队伍名）、`combat-script`（warning）、`back-to-main`（warning）、`task-lock`（error）、`missing`（error，`instance` 为 uid）；`RunReport.hint` 改成传 `key / instance / level`，不再传 `failed` |
| whimbox | 声明 `update-failed`（warning）；key 从 `whimbox-update-failed` 改为 `update-failed`（前缀由宿主加） |
| 其余专项 | 无需改动（不发运行中通知） |

### 3.3 其他插件

| 插件 | 改动 |
|---|---|
| community | 用 `catalog(ctx, 'community', [{ key: 'sign.finished', title: '游戏社区签到汇总', level: 'success' }], { label: '游戏社区' })` 声明；签到汇总改为用返回的发射器 `emit`（不写 `source`），级别按结果计算（有失败为 `error`，需验证为 `warning`，否则为 `success`），`fields` 放各项计数；删除 `mas/community-signed` 和 `Notification` 的使用 |
| notifications（Webhook） | 每个启用的目标注册一个渠道 `notifications.<目标 id>`，目标可以编辑、删除和填写 JSON 模板（§2.10）；另有渠道 `notifications`，`shared: false`：`capabilities: { format: 'text' }`，接收方为「Webhook 目标」（`source: 'notifications.targets'`，由插件注册选项源；指名的目标即使没有启用也照常发送）；`unavailable()` 只在一个目标都没有时报告，没有指名且没有启用的目标时返回 `'skipped'`；载荷按 §2.10；删除目标上的 `failureOnly / community` 和旧版 URL 迁移；目标表的「测试」改为调用 `notifications.test('notifications', 目标 id)` |
| notification-smtp | `channelFeature`；`capabilities: { format: 'text', images: true, texts: true }`，按「发送附件」开关把图片和文本作为邮件附件发送，按「显示日志预览」开关把文本折叠显示在邮件里；接收方「收件邮箱」（带 `pattern`） |
| notification-serverchan | `capabilities: { format: 'markdown', maxTitle: 32, maxBody: 30000 }`；接收方「接收方 SendKey」，`secret: true`；正文使用 `markdown ?? text` |
| notification-satori | `capabilities: { format: 'text', maxBody: 4000 }`；接收方「频道 ID」 |
| notification-qqbot | 直接 `register`（保留自己的扫码页）；`capabilities: { format: 'text', maxTitle: 100, maxBody: 1399 }`，删除自己的截断（发送的是「标题、换行、正文」，合计不超过 QQ 的 1500 字）；接收方「群 OpenID」（单聊写成 `user:<OpenID>`）；扫码页的测试改为调用 `notifications.test(id)` |
| notification-cmcc | `capabilities: { format: 'text' }`，保留按 2000 字分段（改用 `splitText`，它不会把代理对拆到两段）；无接收方 |
| notification-windows | `capabilities: { format: 'text', maxTitle: 64, maxBody: 200 }`；无接收方；配置 `Schema.object({})`；把 `message.path` 交给桌面端，点击通知打开对应条目 |

所有渠道插件都删除 `src/shared/notifications/channel.ts`，从 SDK 导入，SDK 依赖升到 `~0.1.7`。

## 4. 将来 / 待定

1. **图片化正文**：原版可以把通知渲染成图片（app/core/notify/image.py），MASC 暂不提供。
2. **Webhook 请求方式**：目前只支持 POST JSON，不支持 GET 和自定义请求头。

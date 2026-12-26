# C7 计划表契约

> 所属契约体系与例外原则见 [README.md](README.md)。
> 状态：已实现。§1 的现状数据来自 2026-12-17 对 server/、web/ 与 external/plugin-* 最新代码的审计，§2、§3 描述实现后的代码。
> 目标读者：宿主（server/、web/）与所有专项适配插件（external/plugin-*）的维护者。

## 0. 一句话

**"哪天刷什么"只在 MASC 里配一次：计划挂在账号、托管或队列上，宿主按游戏日算出当天的有效配置，合并进运行快照交给专项；专项只把当天的值按脚本格式交出去。脚本看不到周计划，MASC 运行时也不再执行脚本自带的周计划。**

## 1. 现状与问题

### 1.1 宿主自带的计划

- `server/builtin-plugins/plans.ts:28–42`：计划只有"通用任务列表 + 周日至周六各一份任务列表"，只能换"要跑哪些任务"，换不了关卡、次数、队伍等参数。
- `server/run-policy.ts:19–26` 的 `planTasks` 按 UTC+4（北京时间 04:00）取星期，`server/execution.ts:110–117` 的 `forAccount` 用结果整体替换 `script.tasks`。
- 只有声明 `usesPlan` 的专项（`server/adapters.ts:80`，maafw、m9a、mss）在账号表单里出现「任务计划」（`server/workspace.ts:383`）。而 maafw 运行时先把 `adapterConfig` 铺在 `script` 上（`plugin-maafw/src/shared/adapters.ts:165`），托管填了 `tasks` 时计划实际不生效。
- 只能挂在账号上（`Account.planId`，`execution.ts:84`），不能挂托管或队列。
- 计划页 `web/plugin-pages/PlansPage.vue` 只是一张任务名列表；编辑页是十个 textarea（`plans.ts:53–54`）。

### 1.2 专项各自的计划表

| 专项 | 位置 | 形式 | 换日 |
|---|---|---|---|
| okww | `okww-plans.ts`（177 行，集合 `okww-plans`） | 全部 / 按周 / 轮换 N 天，每天一组账号字段覆写；托管详情页里用"选日期 → 编辑"表单逐格编辑；账号字段 `okwwPlan` 绑定（`okww-settings.ts:124`），`okww-run.ts:84` 运行时取当天 | `okww-plans.ts:22` UTC+4 |
| oknte | `oknte-config.ts:39–80`、`oknte-ui.ts:17–30, 105–130, 173`（集合 `oknte-plans`） | 同上，但槽位是两个原生 JSON 文件的补丁，另有自由 JSON "补充覆写"；`oknte-run.ts:37–39` 取当天 | `oknte-config.ts:48–49` UTC+3（北京时间 05:00）；`每周开始运行日` 另做本地 / 游戏日对齐（:66） |
| maaend | `lib/maaend/plans.ts`（183 行，集合 `maaend-plans`） | 同上，槽位是原版的 `PlanKey`；账号的 `sanityPlan`、`essencePlan` 两个字段各引用一张计划表（`settings.ts:78、90`），`overlay.ts:196–198` 取当天 | `constants.ts:84–97` UTC+4 |
| mss | `lib/game-plugins/mss.ts:13–52, 115–119` | 账号上三个字段：模式、轮换天数、`planSlots` 文本框（每行 `Monday=关卡\|难度\|次数\|是否\|是否`） | `mss.ts:45` UTC+4 |
| maafw、m9a、mss、maafw-projects（各自一份 shared/maa） | `shared/maa/task-queue.ts:7, 46–50`；编辑器 `client/task-queue.js:185` | 任务实例队列的每一项带 `weekdays` | `task-queue.ts:46` **本地** `getDay()` |
| 同上 | `shared/maa/period.ts:5, 15–25` | 每日 / 每周 / 每月只跑一次的任务记录 | UTC+4 |
| bettergi（执行层） | `bettergi-plan.ts:67–89`；注入 BetterGI 的 `resources/MASOneDragon/main.js:82–194` | 执行计划 JSON 里秘境的 `weeklyDomain`、地脉花的 `weeklyLeyLine` 按星期取值，地脉花另有"当天是否执行" | **本地** `getDay()`（`bettergi-plan.ts:67`、`main.js:89`） |
| bettergi（脚本自带） | BetterGI `OneDragonFlowConfig.cs:322–386`；MASC 账号覆盖 `od_WeeklyDomainEnabled`（`bettergi-queue.ts:15`） | 一条龙档案里每周秘境（周一至周日的秘境、队伍、奖励）和地脉花每天是否运行 | BetterGI 按服务器时间 04:00 |
| maa | `maa-managed-tasks.ts:33–46`（编辑器 JSON 里的 `stage`、`medicine`、`series`） | 没有按天变化；迁移时只认原版的固定关卡，计划表模式直接丢弃（:192–211） | — |
| hsr | M7A `config.yaml` 的 `instance_type`、`instance_names`、`power_plan`（M7A `assets/config/config.example.yaml:118–140`） | MASC 没有暴露副本选择；周常进度按 `hsr-log.ts:156` 的 `gameWeek` | UTC+4 |

原版 AUTO-MAS 的模型（`app/models/config/plan.py:56–80`）：`ALL / Weekly / Rotate`，轮换按 `date.toordinal() % N`；MAA 计划表每天一组 `MedicineNumb / SeriesNumb / Stage / Stage_1..3 / Stage_Remain`，运行时变成 MAA 的 `StagePlan` 备选关卡列表（`plugins/script_maa/.../AutoProxy.py:664–709`）；通用脚本计划表按天换整份原生配置，换日时间可设（`plan.py:213–243`）。MASC 现在把这些拆成了上面 6 份实现，MAA 那份已经丢了。

### 1.3 换日时间

| 位置 | 规则 |
|---|---|
| `run-policy.ts:12`（账号"今日代理"计数）、宿主计划、okww、maaend、mss、period.ts、hsr 周常 | UTC+4 写死 |
| oknte | UTC+3 写死 |
| 调度器：队列项星期（`scheduler.ts:139`）、定时时刻星期（:61、:443） | 本地 0 点 |
| MaaFramework 任务实例星期、BetterGI 执行层 | 本地 0 点 |
| BetterGI、MAA 自身 | 按服务器（国际服、美服、欧服不同） |

### 1.4 根本原因

- 宿主的计划只认"任务列表"，专项要按天换参数只能自己做一套，于是有了 4 份存储、4 套编辑界面和 3 种换日规则。
- 没有"游戏日"的概念，每处都自己写 `+4h` 或 `getDay()`。账号的服务器不同，换日时间也不同，现在全被当成北京时间。
- 专项把计划翻译成脚本自带的周计划（BetterGI 执行层）或在脚本里自己判断星期，和宿主的星期判断不一致。

## 2. 契约

### 2.1 规则

1. **计划只在 MASC 里。** 宿主唯一保存计划（集合 `plans`）。专项不得有自己的计划存储、计划页面或计划选项源；现有的 4 份全部删除（§3）。
2. **交给脚本的只有当天。** 宿主在运行快照里把当天的值合并进托管 / 账号配置；专项按读普通配置的方式读取，再按 C1 的隔离方式写给脚本。不得把整张计划写进脚本（例外见 §2.12 `plan.native`）。
3. **一律按游戏日。** "今天是周几、是第几天、本周 / 本月是哪一期"只能来自宿主的游戏时钟（§2.2）。插件代码里不得出现 `getDay()`、`+4 * 3600_000` 之类的换日计算。
4. **能排期的字段由专项声明。** 只有标了 `plannable` 的托管 / 账号字段能出现在计划里，计划里的值和账号上的值走同样的控件、选项源和校验。
5. **MASC 运行时停用脚本自带的周计划。** 脚本自己也有按天切换的设置时（BetterGI 每周秘境、地脉花每天是否运行；M7A 体力计划），专项在运行期间把它关掉，由 MASC 的当天值接管，避免两套换日规则打架。单独打开脚本时一切照旧（C1）。
6. **删除宿主里的专项硬编码。** `usesPlan` 和"计划 = 任务列表"的特殊处理一并删除。

### 2.2 游戏时钟（server/game-clock.ts）

```ts
// server/game-clock.ts → @auto-mas/plugin-sdk/server/game-clock（浏览器与服务端共用，不引入 node:*）
export type GameClock = {
  /** 显示用，例如「国服 · 北京时间 04:00」。 */
  label: string
  /** 服务器时间相对 UTC 的分钟数，固定偏移、不跟夏令时；'local' 表示主机本地时区（随系统夏令时）。 */
  utcOffset: number | 'local'
  /** 换日时刻：服务器时间 0 点之后的分钟数，0–1439。 */
  reset: number
}

export type GameDay = {
  /** 游戏日，'YYYY-MM-DD'。 */
  date: string
  /** 0 = 周日 … 6 = 周六，与队列 weekdays 的约定相同。 */
  weekday: number
  /** 游戏日所在的 ISO 周（周一开始），'YYYY-Www'。 */
  week: string
  /** 'YYYY-MM'。 */
  month: string
  /** 游戏日距 1970-01-01 的天数，用于轮换。 */
  ordinal: number
  /** 本游戏日的起止时刻（ISO），end 不含。 */
  start: string; end: string
  clock: GameClock
}

/** 没有声明时钟的专项使用：北京时间 04:00（原版"UTC+4 计日"）。 */
export const defaultGameClock: GameClock
/** 固定偏移的服务器时钟，例如 serverClock('美服', -5, 4)。 */
export function serverClock(label: string, utcOffsetHours: number, resetHour: number): GameClock
/** 校验时钟（偏移 −720…840 分钟，reset 0…1439），不合法时抛中文错误。 */
export function checkGameClock(clock: GameClock): GameClock
export function gameDay(clock: GameClock, now?: Date): GameDay
/** 从 from 所在的游戏日起连续 count 个游戏日，用于预览。 */
export function gameDays(clock: GameClock, from: Date, count: number): GameDay[]

/** 通用专项（general、maafw）用的托管字段：换日时间预设（北京时间 04:00 / 05:00、本地 0 点 / 04:00 …），缺省北京时间 04:00。 */
export function dayResetField(key?: string): Field
export function clockFromDayReset(value: unknown): GameClock
```

```ts
// server/adapters.ts
export type AdapterSpec = {
  // ...
  /**
   * 游戏时钟。函数形式按托管配置和账号配置（计划合并之前）给出，例如按账号的服务器区分。
   * 缺省 defaultGameClock。决定时钟的字段不得标 plannable。
   */
  gameClock?: GameClock | ((config: Readonly<{ script: Input; account: Input }>) => GameClock)
}
```

- 宿主提供 `PlanService.clockFor(script)` / `dayFor(script, now)`：对一个运行目标（含 `accountId`）求时钟和游戏日。函数时钟抛错或返回不合法值时，该目标的运行（及其预检）失败并提示"专项给出的游戏时钟无效"；调度器判断队列项星期、每日次数上限时改用缺省时钟，不让一个目标的时钟拖垮整个队列（§2.7）。
- 运行快照带上当天：`script.day: GameDay`（§2.6）。专项运行时只用它；状态页等运行之外的地方用 `gameDay(clock, now)`。

### 2.3 可排期字段

```ts
// server/fields.ts
export type Field = {
  // ...C2 / C6 的现有字段
  /** 可在计划里按天覆盖（docs/contracts/plans.md）。 */
  plannable?: boolean
}
```

- `checkFields` 拒绝把 `plannable` 用在 `password`、`file`、`archive`、`upload` 上。`AdapterCatalog.register` 另外拒绝托管字段中会被复制到运行顶层的键（`command`、`args`、`cwd`、`env`）和宿主保留的键：`id`、`name`、`adapter`、`enabled`、`accountId`、`accountConfig`、`adapterConfig`、`emulatorId`、`gameId`、`projectPath`、`installRoot`、`device`、`planId`、`queueId`、`runOverrides`、`day`、`plan`、`target`。例如 BetterGI 的执行计划字段因此叫 `executionPlan` 而不是 `plan`。
- `form`、`list` 字段可以排期（例如 maafw 的任务实例队列），计划里存整个字段值。
- 计划里的值存储格式与账号上的相同，所以选项源（C6）、`allowCustom`、哨兵项照常可用。
- 专项的可排期字段 = `scriptFields` 与 `accountFields` 中标了 `plannable` 的字段，宿主按 `PlanService.fields(adapter)` 给出 `{ script: Field[]; account: Field[] }`。没有可排期字段的专项不显示计划入口。

### 2.4 计划（server/plans.ts）

```ts
// server/plans.ts → @auto-mas/plugin-sdk/server/plans
/** 一个槽位：对可排期字段的稀疏覆盖，没写的键继承下层。 */
export type PlanSlot = {
  /** 托管字段的覆盖。 */
  script?: Input
  /** 账号字段的覆盖。 */
  account?: Input
  /** false：调度时这一天不运行；true：显式恢复运行；不写则继承。 */
  run?: boolean
  /** 写给自己看的说明，例如"周三开放芯片本"，最多 200 字。 */
  note?: string
}

export type PlanCycle =
  | { kind: 'fixed' }                                   // 每天相同：只用 base
  | { kind: 'weekly' }                                  // days 的键为 '0'…'6'（0 = 周日）
  | { kind: 'rotate'; length: number; anchor: string } // length 2–31；anchor 是"第 1 天"的游戏日 'YYYY-MM-DD'

export type Plan = Row & {
  name: string                // 1–60 字
  description?: string        // 最多 500 字
  adapter: string             // 计划只属于一个专项
  cycle: PlanCycle
  base: PlanSlot              // 每天
  days: Record<string, PlanSlot>   // weekly: '0'…'6'；rotate: '1'…String(length)
  dates: Record<string, PlanSlot>  // 指定游戏日 'YYYY-MM-DD'，最多 60 个
  /** 编辑时用哪个托管查询选项源；缺省为第一个绑定它的托管，再缺省为该专项的第一个托管。 */
  referenceScriptId?: string
  /** 专属计划所属的账号，见 §2.11。 */
  accountId?: string
}

/** 导入、旧版转换交给宿主的计划内容。 */
export type PlanBody = Pick<Plan, 'cycle' | 'base' | 'days' | 'dates'> & { name?: string; description?: string }

/** 当天命中的槽位：每个计划内按 base → 周期槽位 → 指定日期 叠加。 */
export function planSlots(plan: Plan, day: GameDay): { key: string; label: string; slot: PlanSlot }[]
/** 旧数据的轮换天数（Python date.toordinal() % length + 1）换算成 anchor，使今天的序号不变。 */
export function anchorFromOrdinal(length: number, day: GameDay): string
```

- 轮换的第几天：`((day.ordinal − ordinal(anchor)) mod length) + 1`。编辑器显示"今天是第 k 天"，用户改 k 时宿主重算 `anchor`。
- 保存时宿主丢掉空槽位；过去超过 30 天的 `dates` 自动删除；切换周期时不属于新周期的 `days` 键一并删除（编辑器先确认）。

### 2.5 作用范围与优先级

| 范围 | 绑定方式 | 说明 |
|---|---|---|
| 账号 | `Account.planId`（已有） | 最常用 |
| 托管 | `Script.planId`（新增） | 托管下所有账号，以及没有账号的托管 |
| 队列 | `Queue.planIds: string[]`（新增），每个专项至多一个 | 只在该队列运行时生效；队列里同专项的所有托管与账号 |

- 计划的 `adapter` 必须与被绑定的托管一致，保存绑定时校验；队列按专项各选一个。
- 多个范围同时有计划时，**先比范围，再比层级**：队列 < 托管 < 账号，越具体越优先；同一个计划内 base < 周期槽位 < 指定日期。按键逐个取最高优先级的那一层，`run` 同样按此规则。也就是说，账号计划只写了"关卡"，那么"理智药"仍然可以来自托管计划或队列计划。
- 计划的值覆盖托管 / 账号上保存的值。手动运行时的临时覆盖（`scripts.snapshot` 的 `config` 补丁）又覆盖计划。
- **引用的计划用不了时只警告，不影响运行**：计划不存在，或账号、托管引用了别的专项的计划时，忽略这一级引用，用其余范围的计划和保存的值运行；预检结果和运行日志给出警告（"账号「X」引用的计划不存在，已忽略"）。计划已不存在的引用，宿主在运行取快照后解除（`PlanService.releaseMissing`）；专项不符的只忽略，不改绑定。
- **删除计划**：仍被账号、托管或队列使用时先告诉用户谁在用，用户选择「仍然删除」后允许删除。引用随删除一起解除（账号、托管的 `planId` 清空，队列的 `planIds` 去掉该项，引用策略 `detach`），之后按下一级的可用配置运行。`plans.delete` 不带 `force: true` 时，对使用中的计划报错并列出引用者。

### 2.6 解析与运行快照

`ScriptManager.prepareRun`（运行快照，`script-manager.ts:586`）在解析启动目标之前调用 `PlanService.apply(snapshot, now)`：

1. 求时钟和游戏日（用计划合并**之前**的配置），写入 `snapshot.day`。
2. 收集计划：`snapshot.queueId`（调度器写入）对应队列中本专项的计划、托管的 `planId`、`snapshot.accountId` 对应账号的 `planId`。
3. 按 §2.5 合并出 `{ script, account, run }`，跳过 `snapshot.runOverrides` 里的键（手动运行的临时覆盖）。不是本专项可排期字段的键（迁移、工作流写入的计划行，或插件更新后不再 `plannable` 的字段）不合并，记入 `ignored`，原因"「字段」不能在计划中设置"。
4. `adapterConfig = { ...adapterConfig, ...合并后的 script }`，`accountConfig = { ...accountConfig, ...合并后的 account }`。
5. 合并后按完整字段表重算可见性：计划写了、但当前不可见的键还原为原值，记入 `ignored`。对计划写入的每个键做 `fieldIssue` 检查，不合法时运行失败（`NonRetryableError`）："计划「X」{槽位}的「{字段}」无效：{原因}"。
6. 写入 `snapshot.plan`：

7. **运行前检查过期的计划值**（`PlanService.expired`）：预检和运行开始时，把本次计划写入的、有选项源的下拉值对照选项源。值已经不在选项里或当前不可用（活动关卡结束、脚本本地资源变化）时**只警告**："计划「X」的值可能已失效：关卡的选项无效：CE-6"，写进预检结果和运行日志，运行照常，由专项按自己的兜底处理。`allowCustom` 字段不检查；账号、托管上直接保存的值不在这一步检查（C6 §4）。

```ts
// server/execution.ts
export type Script = Row & {
  // ...
  planId?: string
  /** 队列运行时由调度器写入，用于取队列计划。 */
  queueId?: string
  /** 手动运行临时覆盖的托管字段键，计划不覆盖它们。 */
  runOverrides?: string[]
  /** 运行快照：本次运行的游戏日。 */
  day?: GameDay
  /** 运行快照：计划的生效情况。 */
  plan?: PlanTrace
}

export type PlanTrace = {
  run: boolean
  /** keys：这个计划最终决定了哪些字段（被更高层覆盖的不计），用于"今日计划"日志。 */
  sources: { scope: 'queue' | 'script' | 'account'; planId: string; name: string; slots: string[]; keys: string[] }[]
  /** 被计划改写的键（只记键，不记值）。 */
  script: string[]; account: string[]
  ignored?: { key: string; reason: string }[]
  /** 被忽略的计划引用（不存在、专项不符），写进预检结果和运行日志。 */
  warnings?: string[]
}
```

- 队列运行时调度器写入的 `queueId` 是被运行的队列本身；按队列项或账号缩小范围的运行（`scope:…`）取其原队列，按托管手动运行和"托管与账号"选择不带 `queueId`。
- `adapterFeature` 的运行包装在调用 `spec.run` 前写一行日志：`今日计划（游戏日 2026-12-16 周三，国服 · 北京时间 04:00 换日）：账号计划「刷芯片」· 周三 → 关卡、备选关卡；托管计划「日常」· 每天 → 理智药`。没有计划时只写游戏日。
- `planTasks`、`PlanTasks` 与 `forAccount` 里替换 `script.tasks` 的逻辑删除；计划不再有"任务列表"这一特殊形态，任务选择也只是一个可排期字段。

### 2.7 调度器与账号计数

- **当天不运行**：合并结果 `run === false` 的目标，队列运行与定时运行时预检记为"跳过"，原因"计划「X」设为今天（周三）不运行"。手动运行、工作流运行仍然执行，并在日志里注明。
  - **队列运行**是运行整个队列，不论由谁发起：定时与启动触发、在调度中心点击运行、MCP 和工作流的"启动队列"。整个队列本来就运行不了的项（托管缺失或停用、账号全部停用）不影响"整个"的判断。
  - **手动运行**是缩小了范围或不经队列的运行：只选部分队列项或账号、从某一项开始、按托管或账号运行、"托管与账号"选择。
- **队列项的星期**（`QueueItem.weekdays`）按每个运行目标自己的游戏日判断，不再用本地 `getDay()`。同一项下服务器不同的账号可能一个跑、一个不跑；不跑的账号在预检和队列结果里逐个记为"跳过"，原因"此队列项今天（游戏日 周X）不执行"。队列编辑器的文案改为"指定星期（按各游戏的游戏日）"。
- 队列项求不出运行目标时（托管已删除、托管或模拟器配置有问题、没有启用的账号），按托管级的游戏日（专项的静态时钟，或函数时钟在托管配置上的结果）判断星期：今天不执行的项记为"跳过"，不会因为这些问题挡住整个队列。
- **定时时刻的星期**（`DailySlot.weekdays`）仍按本地日历：它是闹钟，"每周一 03:00 启动"指的就是本机的周一 03:00；一个队列可能同时有多个游戏，没有唯一的游戏日。触发以后"这一项跑不跑、跑哪一天的计划"再按各自的游戏日判断。
- **账号计数**：`proxyDay`、`proxiedToday`、`limitReached`、`applyRun` 改为接收游戏日（`GameDay.date`），由调用方用账号的时钟求出。账号列表的"今日代理"同样按各账号的游戏日。

### 2.8 专项怎么翻译

1. **读合并后的配置。** 可排期字段在运行时从 `script.adapterConfig` / `script.accountConfig` 读取。若运行需要由它派生的数据，在运行时派生（可复用 `prepare` / `prepareAccount` 里的纯函数），不得只读 `prepareAccount` 保存的派生结果，否则计划不生效。
2. **用 `script.day`。** 周期性记录（maafw 的每日 / 每周 / 每月一次、hsr 周常进度）用 `script.day.date / week / month`；运行之外（状态页、手动标记）用 `gameDay(clock, now)`。
3. **和静态配置走同一条路。** 当天的值与账号上的静态值写给脚本的方式完全相同（参数、副本或 C1 托管会话），不需要知道值来自计划。
4. **停用脚本的周计划。** 见 §2.1 第 5 条，通过 C1 托管会话做键级覆盖，运行后还原。
5. **可选：导入。** 见 §2.9。

### 2.9 导入与旧版转换

```ts
// server/adapters.ts
export type AdapterSpec = {
  // ...
  plans?: {
    /** 用户手动触发的一次性导入：把脚本里现有的按天设置转成 MASC 计划。之后两边不再同步。 */
    importers?: PlanImporter[]
    /**
     * 原版 AUTO-MAS 迁移：scope 'plan' 收到一张旧计划表（PlanConfig 条目）；
     * scope 'account' 收到旧账号配置，账号里自带按天设置时（如 MaaFramework 的 taskSchedules）返回计划。
     */
    fromLegacy?(legacy: { type: string; config: Input }, scope: 'plan' | 'account'): PlanBody | undefined
  }
}

export type PlanImporter = {
  /** `<专项 id>.<名称>`。 */
  id: string
  label: string
  description?: string
  /** 导入对话框里的输入（C2 字段，可用选项源，表单带 scriptId / accountId）。 */
  fields?: Field[]
  /** 读取脚本里的设置；`script.installation` 是托管所选的脚本程序，与运行时相同。返回的值只能使用本专项的可排期字段，宿主照常校验。 */
  read(context: { script: Readonly<Script>; account?: Readonly<Account>; input: Input; signal: AbortSignal }): Promise<PlanBody>
}
```

- 宿主动作 `plans.import { importer, scriptId, accountId?, input, target: 'new' | <计划 id>, bind?: 'account' | 'script' }`（导入对话框用 C2 表单提交，导入器字段也可与其它参数平铺在同一层，缺少 `input` 时按 `fields` 的键取值）：校验后新建计划或替换已有计划的 `cycle / base / days / dates`，可选同时绑定。结果里列出被丢弃的键和原因。
- 迁移（`server/migration/convert.ts`）：旧计划按引用它的账号所属专项调用 `fromLegacy(…, 'plan')`，转换成功的写入 `plans`，失败的不写，并在迁移警告中列出；引用了未转换计划的账号去掉 `planId`。旧账号的 `fromLegacy(…, 'account')` 返回计划时，宿主新建"{账号名}（旧版按天设置）"并绑定到该账号（账号已有 `planId` 时不绑定，只保存）。
- 两种转换结果都先经过与导入相同的检查（`sanitizePlanBody`）：周期必须有效，只保留本专项可排期字段中取值合法的键，超过 30 天前的指定日期和超出周期的槽位丢弃；被丢弃的设置列入迁移警告。选项源的检查留到编辑或运行时。
- 账号引用的旧计划按 `Info.PlanMode`、`Info.SanityMode`、`Info.StageMode`、`Stage.StageMode` 取一个绑定。原版 MaaEnd 账号的 `Info.AutoEssenceMode` 也可引用计划表（只在当天键为基质时刷基质）：这样的计划同样按该账号的专项转换并保存，但不绑定（绑定会连同理智任务一起覆盖），迁移警告提示用户检查后手动绑定。
- 原 okww 的"导入旧版计划表"表单、各专项的 `planFromLegacy` 都并入 `fromLegacy`。

### 2.10 界面

- **计划列表**（`/plans`，`builtin:plans`）：铺满内容区，按专项分组的卡片，每张显示名称、周期、"今天（游戏日）用的槽位"、绑定数量。「新建计划」先在对话框里选专项（只列有可排期字段的专项）并填名称，宿主立即保存一张"按星期"的空计划，再进入它的编辑页（没有单独的 `/plans/new` 路由）。
- **计划编辑**（`/plans/:id`，新视图 `builtin:plan-editor`，`web/plugin-pages/PlanEditorPage.vue`）：
  - **画布铺满内容区**：表格，行是可排期字段（按"托管设置 / 账号设置"和字段的 `section` 分组，另有一行"当天运行"），列是「每天」、周期列（周一…周日或第 1…N 天）和指定日期列（「+ 指定日期」添加）。今天对应的列高亮并标"今天"。
  - 单元格显示取值的标签，未覆盖的显示为灰色"继承"。点击单元格在弹层里用与表单相同的控件编辑（从 `WidgetSection.vue` 抽出的单字段控件 `FieldInput.vue`，含 C6 选项源、`allowCustom`、自定义编辑器），可"清除覆盖"。选项源查询带上参照托管的 `scriptId` 和它已保存的 `sourceBy` / `sourceInputs` 值（`plans.context` 查询给出）；某一列覆盖了这些依赖字段时（例如周一改了副本类型），该列按"已保存值 → 每天 → 周期槽位 → 指定日期"叠加后的值单独查询，与保存时宿主的校验一致。
  - 单元格是带 `aria-label`（字段 · 列：取值）的按钮，打开弹层后焦点移入弹层，Esc 或关闭后回到单元格。清除覆盖后留下的空槽位随即删除，不会误报"有未保存的修改"。「+ 指定日期」不提供 30 天以前的日期（保存时会被删除）。
  - 顶部操作：保存、放弃修改、切换右侧栏。未保存时离开页面提示：控制台内的链接、页头返回按钮、浏览器前进后退都经过页面注册的离开守卫（`web/navigation.ts` 的 `registerLeaveGuard`）；关闭或刷新窗口走 `beforeunload`，桌面版由主进程的 `will-prevent-unload` 弹出确认（退出程序时不再询问）。
  - 保存时提交整张计划，没有提交的可选项（例如清空的「选项参照托管」）即被删除；清空参照托管表示"自动"，下拉框以占位文字显示自动选中的托管。
  - **右侧栏默认收起**，分四块：基本信息（名称、说明、专项、周期、轮换长度与"今天是第 k 天"、时钟说明）；选项参照托管；绑定情况（账号、托管、队列，可跳转）；预览（选一个绑定的账号，列出未来 7 个游戏日的有效值与是否运行）；导入（本专项的导入器）。
- **绑定入口**：账号编辑页与托管编辑页的「计划表」分组各有一个下拉框（选项源 `plans.options`，按专项过滤）和「编辑计划」链接；队列编辑页按队列中出现的专项各一个下拉框。
- 专项详情页的"本专项的特殊行为"一栏照常列出 `plan.*` 例外。

### 2.11 权限

计划分两种，用 `Plan.accountId` 区分：

- **共享计划**（没有 `accountId`）：可绑定到多个账号、托管和队列。查看、编辑、绑定、复制、删除和导入都需要 3 级。
- **专属计划**（有 `accountId`）：属于一个账号，每个账号最多一份，只能绑定给这个账号，账号删除时一并删除。

2 级（用户）的规则：

- 只能看到和编辑自己账号的专属计划。`plans.context`、`plans.preview` 只返回自己的账号，不返回其他绑定和托管名单。
- 可修改账号部分中 `level` 为 2 的 `plannable` 字段、当天是否运行和备注。托管部分和更高等级的字段不下发，保存时保留原值；提交了就报错。
- 账号绑定的是共享计划时，只能看到计划名称，可以「复制为我的计划」，原来的托管部分原样保留。只有专项存在 2 级可改的 `plannable` 账号字段时才提供这个入口。
- 只读授权可看不可改。

等级的通用规则见 [access.md](access.md)，实现见 `server/plan-access.ts`。

### 2.12 可声明的例外

| kind | 含义 | 要求 | 当前用例 |
|---|---|---|---|
| `plan.native` | 把整张计划翻译成脚本自带的周计划格式交给脚本，由脚本自己按天切换 | 只在脚本必须这样才能工作时使用；脚本的换日规则必须与专项声明的 `gameClock` 一致；仍走 C1 隔离；`scope` 写被翻译的字段键 | 无 |
| `plan.script-calendar` | 脚本自己还会按日期做决定，MASC 无法关闭（例如"每周从哪天开始"） | `summary` 写清脚本按什么时间判断；专项尽量用 `script.day` 把交给脚本的值对齐到游戏日；`scope` 写脚本的设置键 | oknte：`DailyRoutineTaskConfigs.json` 的 `anomaly_pilgrimage.每周开始运行日`（OK-NTE 按本地星期判断） |

## 3. 迁移计划

不做数据迁移，也不留兼容层：现有的宿主计划（任务列表形态）、okww / oknte / maaend 的计划表集合、mss 的计划文本框、MaaFramework 任务实例的 `weekdays` 都直接作废，用户在新编辑器里重建或用导入器导入。原版 AUTO-MAS 的迁移按 §2.9 走新模型。

### 3.1 宿主

| 范围 | 改动 |
|---|---|
| server/game-clock.ts（新） | §2.2 的类型与函数 |
| server/plans.ts（新） | `Plan`、`PlanSlot`、`PlanCycle`、`PlanBody`、`PlanTrace`、`PlanImporter`；`planSlots`、`anchorFromOrdinal`；`PlanService`（`fields`、`clockFor`、`dayFor`、`resolve`、`apply`、保存校验、导入）作为服务 `mas.plans` 提供 |
| server/fields.ts | `Field.plannable` 与 `checkFields` 的检查 |
| server/adapters.ts | `AdapterSpec.gameClock`、`AdapterSpec.plans`；删除 `usesPlan`；`register` 校验可排期字段、导入器 id、静态时钟；运行包装写"今日计划"日志行 |
| server/run-policy.ts | 删除 `planTasks`、`PlanTasks`；计数函数改收游戏日 |
| server/execution.ts | `Script.planId / queueId / runOverrides / day / plan`；`forAccount` 不再读计划；新增 `scriptPlanReference` |
| server/queue-config.ts、run-pages.ts | `Queue.planIds`、`queuePlanReference`；队列保存校验每个专项至多一个计划；"指定星期"文案 |
| server/script-manager.ts | 删除 `configuredScript` 与计划一致性检查里的计划部分；托管 / 账号保存接受 `planId` 并校验专项；`snapshot` 记录 `runOverrides`；`prepareRun` 调用 `PlanService.apply` |
| server/scheduler.ts | 队列目标带 `queueId`；队列项星期与 `run === false` 按游戏日跳过；`limitReached` 用账号时钟 |
| server/builtin-plugins/execution.ts | `applyRun` 用账号的游戏日 |
| server/workspace.ts | 删除 `accounts.plans`；账号与托管表单的「计划表」分组；"今日代理"按账号时钟 |
| server/builtin-plugins/plans.ts | 重写：列表、编辑页路由、查询 `plans.list / plans.get / plans.adapters / plans.context / plans.preview`、动作 `plans.save / copy / delete / import`、选项源 `plans.options` |
| server/storage-runtime.ts | 注册三条计划引用 |
| server/migration/convert.ts、index.ts | §2.9 的旧计划转换 |
| server/hosted-access.ts、shared-hosted-pages.ts | 计划名称同时取托管与账号的绑定；文案改为「计划表」 |
| 前端 | `PlansPage.vue` 重写；新增 `PlanEditorPage.vue` 并在 `plugin-views.ts` 登记；从 `WidgetSection.vue` 抽出单字段控件 `FieldInput.vue`；`QueueEditorPage.vue` 增加计划选择；`navigation.ts` 的离开守卫与 `App.vue` 的导航、`desktop/main.cjs` 的 `will-prevent-unload`；新文案进 `locale.ts` |
| SDK | 新入口 `server/game-clock`、`server/plans`；版本升至 0.1.6 |
| 通用脚本（`general`） | 托管字段 `dayReset`（`dayResetField()`），`gameClock` 由它给出；账号字段 `configSource` 标 `plannable`（对应原版通用脚本计划表"按天换整份配置"） |
| 文档 | 本文；README.md 的 C7 行；`adapter-contract.md` 中 `usesPlan` / `script.tasks` 的说明 |

### 3.2 各专项

| 专项 | 时钟 | 可排期字段 | 删除 / 改动 |
|---|---|---|---|
| maa | 按 `taskSettings` 里开始唤醒的 `client_type`：官服、B 服、繁中服 UTC+8，国际服 UTC−7，日服、韩服 UTC+9，均 04:00 | 新增声明式账号字段「理智作战」：`fightStage`、`fightStage1..3`（备选关卡，均 `source: 'maa.stages'` + `allowCustom`）、`fightMedicine`、`fightSeries`、`fightRemainStage`、`fightAnnihilation`，全部 `plannable` | 这些参数移出 `maa-task-settings` 编辑器；运行时按 `script.day.weekday` 取第一个今天开放的关卡（开放日来自 `maa.stages`），恢复原版备选关卡含义；`fromLegacy` 转换原版 `MaaPlanConfig` 与账号的固定关卡。迁移只在账号有固定关卡时打开理智作战；计划表模式的账号不打开（计划可能转换或绑定失败，否则会去刷上次的关卡），由用户核对计划后打开 |
| maafw、m9a、mss（shared/maa 一致） | maafw：`dayResetField()`；m9a、mss：北京时间 04:00 | 托管与账号的 `preset`、`tasks`、`taskQueue`、`projectOptions` | 删除任务实例的 `weekdays`（类型、校验、`activeMaaTaskQueue` 的星期过滤、编辑器的星期复选框）；仍保存着 `weekdays` 的队列运行时写一行日志提示改用计划表（`staleWeekdayWarning`）；`period.ts` 改用 `script.day`，`MaaRunScope.day` 必填、运行快照缺少时运行失败；删除 `usesPlan`；旧版 `taskSchedules` 由 `fromLegacy(…, 'account')` 转成按星期的计划：只写与全部实例不同的星期，当天有启用实例时覆盖 `taskQueue`，没有时只写 `run: false`（不写空队列） |
| mss | 同上 | 新增 `tribulationDifficulty`、`tribulationTimes`、`tribulationSkipDifficulty`、`tribulationConsumeAll`，连同 `tribulationStage` 均 `plannable` | 删除 `planMode`、`rotateDays`、`planSlots` 与 `parseMssPlan`、`currentMssSlot` |
| maafw-projects | — | — | shared/maa 与 maafw 保持一致 |
| okww | 北京时间 04:00 | 原 `okwwPlanDayFields` 全部 `plannable` | 删除 `okww-plans.ts`、`okwwPlan` 字段、`okww.plans` 选项源、托管详情页的计划表组件；`OkwwPlanConfig` 走 `fromLegacy` |
| oknte | 北京时间 05:00 | 原计划表单的体力任务字段改成账号字段并 `plannable`，"补充覆写"改为账号字段 `routinePatch`（`plannable`） | 删除计划存储、`oknte.plans`、计划表单、`currentSlot` / `planPatch` 的换日；`每周开始运行日` 用 `script.day` 对齐并声明 `plan.script-calendar`；`OkNtePlanConfig` 走 `fromLegacy` |
| maaend | 北京时间 04:00 | 理智、基质、采集等现有账号字段 `plannable`；`sanityTaskType` 增加"当天改刷基质"（总会运行基质刷取任务，`essenceMode` 为沿用实例时用实例自己的基质设置） | 删除 `lib/maaend/plans.ts`、`maaend-plans`、`maaend.plans`、`sanityPlan`；`essencePlan` 改为 `essenceMode`（固定 / 沿用实例）；删除 `constants.ts` 的 `gameClock` / `ordinal` / `weekdayName`；`MaaEndPlanConfig` 走 `fromLegacy` |
| bettergi | 按账号 `server`：官服、B 服、亚服、港澳台服 UTC+8，欧服 UTC+1，美服 UTC−5，均 04:00 | 队伍、策略、`od_*` 覆盖、`disabledTasks`、执行计划 `executionPlan`（`plan` 是宿主保留键，§2.3）；新增地脉花 `leyLineOutcropType`、`leyLineCountry` | 运行时在临时一条龙档案里关闭 `WeeklyDomainEnabled` 和 `LeyLineRun*`；删除 `od_WeeklyDomainEnabled`；执行计划去掉 `weeklyDomain` / `weeklyLeyLine`，`main.js` 删除 `runDayKey` 与全部按星期的逻辑；当天的执行计划仍在使用这些按星期的表时运行失败（`NonRetryableError`），提示用导入器转成计划；导入器：一条龙档案的每周秘境与地脉花、旧执行计划里的按星期设置；`fromLegacy(…, 'account')` 把原版账号执行计划里的按星期设置转成同样的计划 |
| hsr | 按账号 `server`：国服 / B 服、亚服、港澳台服 UTC+8，欧服 UTC+1，美服 UTC−5，均 04:00；缺省国服。该字段只决定换日，不改三月七或 SRA 的设置 | 新增 M7A 副本类型、副本名（选项源读 `assets/config/instance_names.json`，按类型分组）、挑战次数；`sraProfile`、`task`、`sraTask`、`steps` | 写 M7A `config.yaml` 改为 C1 托管会话（隔离改为 `managed`），计划有副本值时临时清空 `power_plan`；周常进度改用游戏日的 `week`；各副本类型的挑战次数上限（凝滞虚影 8，侵蚀隧洞、饰品提取 6）在预检和运行时检查，不合法时不重试（`NonRetryableError`） |
| src | 按账号 `server`：美服 UTC−5，欧服 UTC+1，其余 UTC+8，均 04:00 | `stageOverride` 与全部关卡覆写字段 | 运行时由合并后的字段求 `srcAccount` |
| zenless | 按账号区服 `gameRegion`：国服、B 服、亚服、港澳台服 UTC+8，欧服 UTC+1，美服 UTC−5，均 04:00；留空按国服（不读实例里已有的区服） | `instance`、`apps`、`afterDone` | 无 |
| whimbox | 北京时间 04:00 | `configSource`、`runAllAccounts`、`oneDragon` | 运行时读合并后的值 |
| baah | 托管新增「游戏服务器」：国服 UTC+8，日服、国际服 UTC+9，均 04:00 | 账号 `profile`（每天换一份 BAAH 配置） | 无 |

## 4. 将来 / 待定

1. **按活动日历自动生成指定日期**：例如从 MAA 云端活动数据生成"活动期间刷活动关卡"的指定日期。需要先有可靠的活动日期来源。

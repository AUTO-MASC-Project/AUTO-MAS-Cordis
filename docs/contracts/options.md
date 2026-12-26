# C6 选项源契约

> 所属契约体系与例外原则见 [README.md](README.md)。
> 状态：已实现。§1 的现状数据来自 2026-12-16 对 server/、web/ 与 external/plugin-* 最新代码的审计。
> 目标读者：宿主（server/、web/）与所有专项适配插件（external/plugin-*）的维护者。

## 0. 一句话

**下拉框的选项一律来自登记过的选项源：专项从脚本安装目录或云端读取，宿主统一负责缓存、失效、兜底、过期提示、手动刷新和保存时的取值校验。脚本更新后下拉框跟着变，读不到时已保存的值原样保留。**

## 1. 现状与问题

### 1.1 宿主的机制

- 字段有 `source` / `sourceBy` / `sourceInputs`（server/fields.ts:47）。`source` 就是一个普通查询的 id，查询返回裸列表 `{ label, value }[]`，或 `null` 表示"此字段不适用"。
- 宿主不知道哪些查询是选项源。专项字段的权限靠 webui.ts:23 的推断：取 `id.split('.')[0]` 当专项 id，再看它的字段里有没有这个 `source`，有就按 `workspace.manage` 放行（ui.ts:310）。这是宿主里按专项 id 推断的硬编码。
- 前端（web/WidgetSection.vue）：
  - 选项只存 `{ label, value }`（:44、:438），没有分组、说明、停用项，也没有来源、时间、是否过期。
  - 任一来源字段的输入变化，`sourceKey`（:577）整体变化，`refreshData` 重查**全部**选项源（:429）；查询共用一个 `loading`（:628）。
  - 任一选项源出错，整张表单顶部一条错误横幅（:445），不知道是哪个字段。
  - 没有"刷新"入口；存量值不在选项里时，`el-select` 只显示裸值。
- 服务端不校验来自选项源的取值：`optionIssue` 遇到 `source` 直接跳过（fields.ts:117）。选项源返回 `null` 只影响前端显示（C2 §2.3）。
- 宿主和前端都不缓存。只有 maa（云端 + 30 分钟内存缓存 + 内置常驻关卡兜底，plugin-maa/src/stage-options.ts:22）和 maaend（`interface.json` 的 mtime + 30 秒，plugin-maaend/src/lib/maaend/resources.ts:93）自己做了缓存。
- `scopedProfileOptions`（server/profile-options.ts:14）把"按托管 ID 取已保存配置、核对托管属于本专项"做成了公共函数，但它用整份已保存配置**替换**输入，表单里未保存的值和其余输入都丢掉。maafw 系为此又写了一套 `accountInput`（plugin-maafw/src/shared/maa/form-options.ts:104），并把每个选项源复制成 `.account.*` 版本。
- 为了让已删除、已停用的设备在下拉框里显示原因，C3 在宿主里加了 `selectedEmulatorId` / `selectedGameId` 两个专用输入（server/workspace.ts:144、server/targets.ts:1110）。

### 1.2 选项提供者清单

宿主：

| 选项源 | 位置 | 数据 | 说明 |
|---|---|---|---|
| `emulators.options`、`games.options` | targets.ts:1102（`${id}.options`），字段 workspace.ts:128、:134 | 数据库 | 靠 `selected*Id` 列出失效的存量值 |
| `emulators.form-instances` | environment/index.ts，字段 environment/pages.ts（模拟器配置的「模拟器实例」） | 调用多开器命令行 | `cache: false`，按 `<驱动>:command` 列出；同一多开器已被其他配置占用的实例标 `disabled` |
| `accounts.plans` | workspace.ts:244，字段 :380 | 数据库 | |
| `queues.scripts` | run-pages.ts:162，字段 :26；QueueEditorPage.vue:78 直接调用 | 数据库 | |
| `scripts.options`、`scripts.adapters` | workspace.ts:243、:245 | 数据库 / 目录 | 没有任何地方使用 |
| `history.options` | builtin-plugins/history.ts:80 | 数据库 | |
| `access.levels.options`、`access.hosted.options`、`access.hosted.account-options`、`access.routes.options` | access-pages.ts:131–146 | 数据库 / 注册表 | |
| `<专项>.native.snapshots` | native-config.ts:277，字段 :208 | 备份集合 | baah、oknte、bettergi 等在详情页表单里复用 |

插件（全部经 `ui.scope` 或 `scopedProfileOptions` 注册为普通查询）：

| 插件 | 选项源 | 数据来自 | 问题 |
|---|---|---|---|
| appearance | `theme.options`（index.ts:20） | 主题注册表 | — |
| maa | `maa.profiles`（index.ts:21） | MAA `profiles/` 目录 | — |
| | `maa.stage.options`（index.ts:58，编辑器 client/maa-task-settings.js:78 调用） | 云端 `api.maa.plus/.../StageActivityV2.json` + 写死的 16 个常驻关卡（stage-options.ts:2） | 绕开选项源，自定 `{ options, stale }` 格式；编辑器用一个 `$stage` 伪字段拼出"从列表选择" |
| bettergi | `bettergi.profiles`、`bettergi.groups`（index.ts:15–16） | `User/OneDragon/`、`User/ScriptGroup/` | — |
| | 无 | 秘境名在 BetterGI 安装目录 `GameTask/AutoTrackPath/Assets/tp.json`（BetterGI MapLazyAssets.cs:44–51 按 `BlessDomain` / `ForgeryDomain` / `MasteryDomain` 取） | 账号覆盖 `od_DomainName` 和队列编辑器的「秘境名称」是手填文本（bettergi-queue.ts:12） |
| | 无 | 战斗策略在 `User/AutoFight/`（BetterGI CombatStrategyCatalog.cs:24） | 「通用战斗策略」`autoBossStrategyName` 手填（bettergi-account.ts:36） |
| hsr | `hsr.sra-profiles`、`hsr.account.{m7a,sra,combined}`（index.ts:25–27） | SRA 配置目录；三份写死的任务列表 | 任务列表是 MASC 自己的运行模式（M7A 命令行动作），不是脚本数据 |
| | `hsr.m7a-accounts`（index.ts:59） | 运行 `m7a --status` | 每次打开表单都启动 M7A 进程 |
| | `hsr.accounts`（index.ts:58） | MASC 账号 | — |
| src | `src.profiles`（index.ts:28） | SRC `config/` | — |
| | 无 | 关卡 | 整份关卡表写死在 src-stages.ts:2（116 行），账号字段（src-account.ts:24）和原生设置表单（src-settings.ts:7）各拼一次；SRC 自己的选项在 `module/config/argument/args.json` |
| okww | `okww.plans`、`okww.plan.options`（okww-plans.ts:132–133） | 插件计划表 | 选项里混着值为空串的"新建 / 不绑定"哨兵项 |
| | 无 | 无音区、凝素领域、周常首领等只是序号（okww-settings.ts:52–53、:64–66），首领名写死（:67） | OK-WW 配置只存序号和英文名，脚本没有可读的名称表 |
| oknte | `oknte.native.task-configs`（oknte-settings.ts:129）、`oknte.config.targets` / `.files`（oknte-ui.ts:159–161）、`oknte.plan.options` / `.choices`（:175–176） | 原生配置目录、配置副本、计划表 | 计划表选项同样混着哨兵项 |
| zenless | `zenless.instances`、`zenless.apps`（index.ts:8–9） | 一条龙实例配置；解析 `src/zzz_od/application/**` 的 Python 常量声明（zenless-catalog.ts:97） | 解析 Python 源码，格式随上游变化 |
| | `zenless.native.apps`、`zenless.native.instances`（zenless-configuration.ts:205–206） | 同上 | `zenless.native.apps` 与 `zenless.apps` 完全重复；`native.instances` 取值是字符串、过滤规则不同，是另一份数据 |
| maaend | `maaend.instances`、`maaend.opt.<7 种>`（index.ts:24–28） | MaaEnd 实例；`interface.json` 里的 MaaEnd 专有选项名（resources.ts） | 武器选项把"分组 · 名称"拼进标签（runtime.ts:120），没有分组 |
| | `maaend.native.tasks`（index.ts:33）、`maaend.plans.{pick,sanity,essence}`（plans.ts:121–123） | 原生配置、计划表 | 计划表选项混着 `Fixed` / `Native` 哨兵项 |
| maafw、m9a、mss（各自一份 shared/maa） | `<id>.{controllers,resources,presets,tasks,options}` 与 `<id>.account.{…}`（form-options.ts:80–122），`mss.account.tribulation-stages`（:118） | ProjectInterface `interface.json` | 每个选项源复制成托管、账号两份；`tribulation-stages` 依赖 MSS 专有的"悬赏试炼关卡"选项名 |
| maafw-projects | `maafw.managed.options` / `.revisions` / `.release-assets`（index.ts:70–76） | 项目副本库；GitHub Release | `release-assets` 每次查询都访问 GitHub |
| whimbox | `whimbox.native.steps`、`whimbox.account.settings`（index.ts:20–21） | 原生一条龙配置；`python-embedded/.../whimbox/assets/*.json`（whimbox-settings.ts:44） | 后者返回 `SchemaNode`，读取奇想盒包内的私有资源 |
| baah | `baah.profiles`（index.ts:13）、`baah.pipelines`（:29）、`baah.account.profiles`（:30，编辑器 client/baah-account-profile.js:51 调用） | BAAH `BAAH_CONFIGS/` 与其中的流程键 | `baah.account.profiles` 与 `baah.profiles` 数据相同；`baahPipelines` 吞掉所有错误返回空列表（baah.ts:152–157） |

此外 M7A 的副本选择（`assets/config/instance_names.json`，按"副本类型 → 副本名"组织）目前完全没有暴露。它属于"每天刷什么"，由 C7 计划表连同写入方式一起处理，见 §4。

### 1.3 根本原因

- 选项源只是"返回列表的查询"，宿主无法区分它和别的查询，于是缓存、过期、出错、权限、校验都没有地方统一做。
- 读脚本本地数据要自己写"按托管取配置、找安装目录、读文件、缓存"，成本高，很多专项就直接写死或让用户手填。
- 存量值失效、云端不可用这些情况，各家要么不处理，要么自定格式（MAA 的 `stale`、C3 的 `selected*Id`）。

## 2. 契约

### 2.1 规则

1. **`Field.source` 只能指向登记过的选项源。** 选项源用 `ui.optionSource` 登记，或写在 `AdapterSpec.optionSources` 里由 `adapterFeature` 登记。普通查询不再能当选项源用；登记的选项源也是查询（同一个 id），但输入、输出由宿主定义。
2. **脚本数据从脚本里读。** 关卡、副本、秘境、任务、配置档等随脚本或游戏版本变化的列表，必须从脚本安装目录（或云端）读取。脚本确实没有可读数据时才允许写死，并声明 `option.hardcoded`（§2.10）。MASC 自己的运行模式（如 M7A 的命令行动作、"沿用原生配置"这类哨兵项）不是脚本数据，用静态 `options` 即可。
3. **只存 `value`。** 标签、分组、说明只用于显示，存储值不变，所以本契约不涉及数据迁移。
4. **读不到不丢数据。** 选项源失败或存量值不在选项里时，已保存的值原样保留并在表单上标注；只有用户**新选**的值才需要在选项里。
5. **宿主里不再按专项 id 推断。** 删除 webui.ts 的 `fieldOption` 推断和 C3 的 `selected*Id` 专用输入。

### 2.2 共享类型（server/fields.ts）

```ts
// server/fields.ts（浏览器与服务端共用）
import type { SchemaNode } from './schema.ts'

/** 静态选项与选项源返回的选项共用这一类型。 */
export type FieldOption = {
  label: string
  value: FieldScalar
  /** 同组的选项排在一起，组名作为小标题，组按首次出现的顺序排列。 */
  group?: string
  /** 选项下方的一行说明，例如"二四六日开放"。 */
  description?: string
  /** 显示但不能新选；已保存的值可以保留（§2.8）。 */
  disabled?: boolean
  /** 其它界面语言的文字，键是控制台的界面语言（如 `en`）。`label` 等始终是简体中文。 */
  translations?: Record<string, { label?: string; group?: string; description?: string }>
}

export type Field = {
  // ...C2 的现有字段
  /**
   * select / multiselect：可搜索，并允许填写不在选项里的值（例如 MAA 关卡代号）。
   * 新值只做种类检查，不做成员检查。
   */
  allowCustom?: boolean
}

/** 前端查询选项源时提交的内容。 */
export type OptionQuery = {
  /** 字段的 sourceBy、sourceInputs 对应的当前值，以及表单的 scriptId / accountId。 */
  values?: Record<string, unknown>
  /** 字段当前的值；只交给 `cache: false` 的选项源，用来给失效的存量值附上原因。 */
  selected?: FieldScalar[]
  /** 手动刷新：跳过缓存和云端 TTL 重新读取。 */
  refresh?: boolean
}

/** 选项源的统一返回。 */
export type OptionResult = {
  /** false：此字段在当前输入下不适用，前端隐藏它（取代原来的 `null`）。 */
  applicable: boolean
  /**
   * fresh：刚读到或缓存仍然有效；
   * stale：给出的是上次成功的结果、内置兜底，或部分数据（如云端）没读到；
   * failed：什么都没有，options 为空。
   */
  state: 'fresh' | 'stale' | 'failed'
  options: FieldOption[]
  /** 只有 `output: 'schema'` 的选项源有：json-object 子表单。 */
  schema?: SchemaNode
  /** stale / failed 的原因（中文）。 */
  message?: string
  /** 数据读取的时间（ISO）。 */
  resolvedAt?: string
}
```

`checkFields` 增加：`allowCustom` 只能用在 `select` / `multiselect` 上；`source` 只能用在 `select`、`multiselect`、`json-object` 上；没有 `source` 的字段只有声明了 `form` 或 `actions` 时才能写 `sourceBy` / `sourceInputs`（表单源和字段按钮用它们拿输入，如 bettergi 的 `queue`）。

静态 `options` 和 `source` 可以同时写：静态选项排在最前面，始终有效，不随选项源失效。哨兵项（"沿用原生配置"、"不绑定计划表"、"新建计划表"）一律这样写，选项源只返回真正的数据。

**多语言标签**：脚本自带其它语言的名称时，选项源在同一次读取里把它们写进 `translations`，并把对应的翻译文件加进 `watch`。查询不带语言，各语言共用一份缓存，切换界面语言不用重查。控制台按界面语言取 `translations[语言]`，缺哪一项就用中文的 `label` / `group` / `description`；分组始终按中文 `group` 归类。宿主的提示和校验信息用中文 `label`。翻译文件读不到时不写 `translations`，不影响选项。

### 2.3 登记（server/option-sources.ts）

```ts
// server/option-sources.ts → @auto-mas/plugin-sdk/server/option-sources
export type OptionContext = {
  /** 提交的 OptionQuery.values。 */
  values: Readonly<Input>
  /** values.scriptId 对应的已保存托管；登记时带 adapter 的选项源，宿主已核对它属于该专项。 */
  script?: Readonly<Script>
  /** values.accountId 对应的已保存账号，宿主已核对它属于 script。 */
  account?: Readonly<Account>
  /**
   * 当前表单的有效托管配置：script.adapterConfig 上叠加 values 里的非空值（不含 scriptId、accountId）。
   * 托管表单（尚未保存，按安装路径字段查询）和账号表单（按 scriptId 查询，带账号上的覆盖）都从这里取安装路径和相关选择。
   */
  config: Readonly<Input>
  /** OptionQuery.selected，只对 cache: false 的选项源提供。 */
  selected?: readonly FieldScalar[]
  /** 从控制台查询的调用者，只对 cache: false 的选项源提供（按用户筛选的列表，如 history.options）；服务端读取时为空。 */
  actor?: Readonly<AccessPrincipal>
  /** 本次读取的中止信号：宿主的 20 秒超时（key、watch、resolve 合计）。浏览器取消请求不会中止服务端的读取。 */
  signal: AbortSignal
  /** 云端读取，只对声明了 `cloud` 的选项源可用，见 §2.6。 */
  fetch: CloudFetch
  /** 部分数据没读到但仍有结果可给时调用，结果标为 stale 并附上原因。 */
  stale(message: string): void
}

export type OptionSourceSpec = {
  /** 所属专项：values.scriptId 必须是该专项的托管。写在 AdapterSpec.optionSources 里时由宿主填写。 */
  adapter?: string
  /** 谁可以查询；缺省见 §2.9。函数形式拿到的是 OptionQuery.values。 */
  access?: UiGuard<Input>
  /** 'options'（缺省）给 select / multiselect；'schema' 给 json-object 子表单。 */
  output?: 'options' | 'schema'
  /**
   * 缓存策略。false：每次现查，不落盘（宿主实体、插件自己的存储、即时的网络列表）。
   * 缺省 `{}`：按 key 缓存，落盘保存上次成功的结果。
   */
  cache?: false | {
    /** 数据的身份，通常是安装目录加上影响结果的选择（控制器、资源、服务器）。缺省为 config 与 values 的稳定 JSON。 */
    key?(context: OptionContext): string | Promise<string>
    /** 这些文件或目录的大小 / 修改时间变化时缓存失效（脚本资源文件、配置档目录）。目录只看自身的修改时间。 */
    watch?(context: OptionContext): string[] | Promise<string[]>
    /** 缓存最长有效期（毫秒）。缺省：有 watch 时不限，否则 60 秒。 */
    ttl?: number
  }
  /** 允许经 context.fetch 访问的主机名；需要声明 `option.cloud` 例外。 */
  cloud?: readonly string[]
  /** 解析脚本的私有文件格式（不是 ProjectInterface 这类公开格式）；需要声明 `option.local-format` 例外。 */
  localFormat?: boolean
  /** 读取失败且没有上次成功的结果时使用的内置列表；需要声明 `option.hardcoded` 例外。 */
  fallback?: readonly FieldOption[]
  /** 读取选项。返回 null 表示此字段不适用；出错时抛出中文错误。 */
  resolve(context: OptionContext): FieldOption[] | SchemaNode | null | Promise<FieldOption[] | SchemaNode | null>
}

// server/ui.ts
class UiRegistry {
  /**
   * 登记选项源 `name`，作用域释放时注销。名字重复、格式不对（`<前缀>.<名称>`，带 adapter 时前缀必须是专项 id）时抛错。
   * 用了 cloud / localFormat / fallback 时，`exceptions` 里必须有对应的例外且 scope 含 `name`，否则抛错。
   */
  optionSource(ctx: Context, name: string, spec: OptionSourceSpec, exceptions?: readonly ContractException[]): void
  /** 服务端取选项（不经权限检查），供保存校验和宿主内部使用。 */
  resolveOptions(name: string, query: OptionQuery): Promise<OptionResult>
  /** 保存前校验来自选项源的新值，见 §2.8。不合法时抛 FieldError。 */
  checkSourcedValues(fields: readonly Field[], input: Readonly<Input>, options: {
    /** 条件与选项源输入取不到 input 里的值时，从这里取（如 scriptId / accountId）。 */
    context?: Readonly<Input>
    /** 已保存的值：等于它的值不查询选项源。 */
    previous?: Readonly<Input>
    /** 只检查这些字段；可见性仍按完整的 fields 计算（运行级覆盖只检查被覆盖的字段）。 */
    keys?: readonly string[]
  }): Promise<void>
}

// server/adapters.ts
export type AdapterSpec = {
  // ...
  /** 本专项的选项源，键是完整名字（必须以 `<id>.` 开头）。adapterFeature 用 spec.exceptions 登记它们。 */
  optionSources?: Record<string, OptionSourceSpec>
}
```

- 需要插件运行时资源（插件存储、服务）的选项源，可以在 `apply` 里直接调用 `ui.optionSource`，带上 `adapter` 和需要的 `exceptions`。
- 非专项插件（appearance、maafw-projects）和宿主功能同样用 `ui.optionSource`。

`server/profile-options.ts` 改为：

```ts
/** 下拉字段：选项来自 `source`，按 `scope`（安装路径字段或托管 ID）查询。签名不变。 */
export function profileOption(key: string, label: string, source: string, scope: 'command' | 'scriptId', required?: boolean): Field
/** 列出目录里唯一、合法的配置文件名（去掉扩展名）。签名不变。 */
export function profilesIn(directory: string, extensions?: string[]): Promise<FieldOption[]>
/** 配置档选项源：按 directory 列出 profilesIn，key 为目录，watch 该目录。directory 返回 null 时字段不适用。 */
export function profileSource(directory: (context: OptionContext) => Promise<string | null> | string | null,
  extensions?: string[], spec?: Partial<OptionSourceSpec>): OptionSourceSpec
```

`scopedProfileOptions` 删除：按托管取配置、核对归属由宿主的 `OptionContext` 完成。

### 2.4 查询与输入

- 前端用 `options(source, query)` 查询（web/api.ts 新增，内部就是 `query(source, OptionQuery)`）。字段的 `sourceBy`、`sourceInputs` 指向的值放进 `values`；表单 `fixed` 里的 `scriptId`、`accountId` 也放进去。
- `sourceBy` 的值为空时字段隐藏，不查询（沿用 C2 §2.3）。
- 宿主解析 `values.scriptId` / `values.accountId`：找不到时结果为 failed（"未找到对应托管" / "账号不属于该托管"）；带 `adapter` 的选项源遇到别的专项的托管同样 failed。
- `config` 的叠加规则只有一条：`values` 里的非空值覆盖已保存的托管配置。因此一个选项源同时服务托管表单（输入是未保存的 `command` / `projectPath`）和账号表单（输入是 `scriptId` 加账号上的覆盖，如 maafw 的 `controller`），不再需要 `.account.*` 副本。

### 2.5 读取顺序、缓存与失效

对 `cache` 不为 `false` 的选项源，宿主按下面的顺序给出结果：

1. **内存或磁盘上的有效缓存**：同名同 key，`watch` 的指纹（每个路径的大小和修改时间，不存在记为缺失）没变，且没超过 `ttl`。`refresh` 时跳过这一步。→ `fresh`
2. **现读**：调用 `resolve`。成功则写入内存和磁盘（`<dataDir>/option-cache/<sha256(name, key)>.json`），→ `fresh`；`resolve` 里调用过 `context.stale()` 时 → `stale`。
3. **上次成功的结果**：现读失败时取磁盘上同 key 的最近一份（不论是否过期）→ `stale`，`message` 为错误原因，`resolvedAt` 为那份结果的时间。
4. **内置兜底**：`fallback` → `stale`。`key` 或 `watch` 本身出错（如安装目录损坏，找不到程序）时同样走到这一步。
5. 都没有 → `failed`。

其余规则：

- 同名同 key 的并发查询合并为一次读取；`refresh` 的查询只和别的 `refresh` 查询合并，不会拿到普通查询（可能命中缓存）的结果。
- 一次读取（`key`、`watch`、`resolve` 合计）超过 20 秒中止，按失败处理（"读取选项超时"）。
- "按安装目录缓存"靠 `key`：多个托管指向同一个安装目录时共用一份缓存。脚本更新会改动资源文件，`watch` 的指纹随之变化，缓存自动失效；用户也可以随时点"刷新选项"。
- `cache: false` 的选项源每次现查，不落盘，出错直接 `failed`。宿主实体（模拟器、游戏、计划、托管、账号、历史）、插件自己的存储（计划表、项目副本）都用它。
- 返回 `null`（不适用）也会缓存，规则同上。
- `resolve` 调用过 `context.stale()` 的结果同样缓存，但最多 60 秒有效（`ttl` 更短时取 `ttl`），让一次没读到的部分数据尽快重试。
- 磁盘缓存只是性能和离线兜底，可以随时删除；不需要迁移。空结果（没有选项也没有 `schema`，例如半截安装路径下的配置档列表）只放内存，不落盘。
- 缓存有上限：内存里的结果、云端响应各保留最近使用的 500 份；磁盘上 `option-cache/` 与 `option-cache/fetch/` 每小时至多清理一次，删除 30 天前的文件，并各只保留最新的 1000 个。

### 2.6 云端读取

```ts
export type CloudFetchOptions = {
  /** 超时，缺省 10 秒，最多 30 秒。 */
  timeoutMs?: number
  /** 响应体上限，缺省 2 MiB，最多 16 MiB，超出即失败。 */
  maxBytes?: number
  /** 成功的响应在多长时间内直接复用、不再访问网络，缺省 30 分钟。 */
  ttlMs?: number
  headers?: Record<string, string>
}
export type CloudFetch = {
  json(url: string, options?: CloudFetchOptions): Promise<unknown>
  text(url: string, options?: CloudFetchOptions): Promise<string>
}
```

- 只允许 `https:`，主机名必须在选项源的 `cloud` 列表里（重定向后的最终地址同样检查）。没有声明 `cloud` 的选项源调用即抛错。
- 响应按"选项源名 + URL + 请求头"缓存在内存和 `<dataDir>/option-cache/fetch/` 下，不同选项源、不同请求头之间不共用；带 `Authorization`、`Cookie`、`Proxy-Authorization` 请求头的响应只放内存，不落盘。`ttlMs` 内直接返回缓存；`refresh` 时重新请求，但同一 URL 10 秒内只请求一次。
- 代理：Mirror酱插件的「代理」设置同时用于云端选项，留空或插件停用时直连。宿主只有这一处代理设置，选项源不自己处理代理。
- 请求失败（网络、HTTP 状态、超时、超限）时：有上次成功的响应就返回它，并自动调用 `context.stale('云端数据暂不可用（原因），使用 {时间} 的缓存')`；没有就抛出 `云端数据获取失败：原因`，由选项源决定是否只用本地数据继续（这时应调用 `context.stale`）。
- **缓存型**云端选项源必须走 `context.fetch`。**即时型**（`cache: false`，用于更新、安装等动作向导，列表必须和随后的动作用同一个客户端校验）可以复用插件已有的下载客户端（代理由该客户端自己负责），失败即 `failed`；同样要声明 `cloud` 和 `option.cloud`。

### 2.7 前端（web/WidgetSection.vue）

- 每个来源字段单独记录 `OptionResult`、单独加载状态。只有某个字段自己的 `source` / `sourceBy` / `sourceInputs` 的值变化时才重查这个字段（按文本比较），其它字段不动。
- 表单有来源字段时，在表单操作区显示 **「刷新选项」** 按钮：对所有可见的来源字段带 `refresh: true` 重查，进行中显示"正在刷新选项…"。按钮文字和下表的提示按控制台界面语言翻译（插值的值和原因不翻译）。
- 选项显示：
  - 有 `group` 时用 `el-option-group` 分组；`description` 显示在选项标签下方；`disabled` 的选项灰显不可选；文字按界面语言取 `translations`（§2.2）。`multiselect` 里已选中的 `disabled` 项只灰显，仍可取消选择（否则 Element Plus 会锁住它的标签）。
  - 选项超过 10 个，或字段 `allowCustom` 时可搜索；`allowCustom` 时还可以直接输入新值。
- 字段下方的提示（不再用整张表单的横幅）：

| 情况 | 提示 |
|---|---|
| `stale` | `选项可能不是最新：{message}`，有 `resolvedAt` 时附 `（{本地时间} 读取）` |
| `failed` | `无法读取选项：{message}` |
| 存量值（等于表单打开时的已保存值）不在选项里，且字段不是 `allowCustom` | `已保存的「{value}」不在当前选项中，保存时会保留。`；下拉框里以 `{value}（当前选项中没有）` 显示该值 |
| 本次新选的值不在选项里（如改了 `sourceInputs` 后），且字段不是 `allowCustom` | `「{value}」不在当前选项中，请重新选择。`（保存会被 §2.8 拒绝） |
| `applicable: false` | 字段隐藏（同原来的 `null`） |

- `json-object` 字段用 `OptionResult.schema` 渲染子表单，其余行为同上。
- 只有 `widget.query` 本身出错才显示表单顶部的横幅。
- `options()` 收到的不是 `OptionResult`（`source` 指向普通查询或未登记）时按 `failed` 显示：`无法读取选项：{source} 不是登记过的选项源`。
- QueueEditorPage.vue 的托管列表改用 `options('queues.scripts')`。

### 2.8 保存时的校验

宿主在自己管存储的地方（托管保存、账号保存、运行级覆盖），在 `parseFields` 之前调用 `ui.checkSourcedValues(fields, input, { context, previous })`。`previous` 是已保存的托管配置或账号配置。只检查**可见**的、有 `source` 的 `select` / `multiselect` 字段，逐个值（`multiselect` 逐项）按下表处理：

| 情况 | 结果 |
|---|---|
| 值等于已保存的值（`multiselect`：已保存列表里有这一项） | 接受，不查询选项源（读不到也不丢数据） |
| 是字段的静态选项 | 接受 |
| 字段 `allowCustom` | 接受（种类检查照常由 `parseFields` 做） |
| 在选项源的结果里（`fresh` 或 `stale` 都算） | 接受；是 `disabled` 项时拒绝：`{label}的选项当前不可用：{选项标签}` |
| 不在结果里 | 拒绝：`{label}的选项无效：{value}`（C2 的文案） |
| 选项源 `failed` | 拒绝：`暂时无法读取{label}的选项（{message}），请刷新选项后重试` |
| 选项源 `applicable: false` | 拒绝：`{label}当前不适用` |

- 查询走 §2.5 的缓存，不带 `refresh`。表单刚读过选项，通常直接命中缓存。
- 字段的 `source` 没有登记（例如提供它的插件未启用）时拒绝：`{label}的选项源不可用：{source}（提供它的插件可能未启用）`。
- 运行级覆盖只检查被覆盖的字段（`keys`），但可见性按完整的托管字段和合并后的配置计算（含依赖字段的 `default`）。
- 错误抛 `FieldError`，前端标在对应字段下。
- 用户修改来源字段时走同一套校验（`saveAccount` 是唯一入口）。插件自己处理的表单动作需要同样的校验时，调用 `ui.checkSourcedValues`。
- 原生配置编辑（`registerNativeConfiguration` 的 `<专项>.native.edit`）：`edit` 可以写成 `{ fields, apply }`，宿主在 `apply` 之前用这些字段调用 `checkSourcedValues`（不带 `previous`：编辑表单不回填文件里的值，提交的来源值都是新选的）。src 的原生设置表单这样登记。

**运行前的检查**（`PlanService.expired`，预检和运行开始时各一次）：

- 对照选项源检查本次运行用到的、可见的来源下拉值，包括托管和账号上保存的值，以及计划写入的值。值不在选项里、是停用项或当前不适用时**只警告，不阻止运行**：「账号的值可能已失效：关卡的选项无效：CE-6」，写进预检结果和运行日志。没有「阻止」的设置。
- `allowCustom` 字段和静态选项不检查。选项源读取失败时不警告（`unread: 'ignore'`），读不到不等于失效。
- 失效后怎么办由专项决定。

**按顺序的备选**：选项会经常失效的字段（活动关卡、按天开放的副本），专项应提供多个按顺序的候选字段（如「关卡」「备选关卡 1」「备选关卡 2」），运行时使用第一个有效的，并在日志里写明用了哪个、跳过了哪些和原因。

- 确定失效（已结束、已从列表删除、今天未开放）的候选才跳过；选项源读不到时按有效处理。
- 允许手填的候选不在列表里时，不能确定是失效还是列表没收录：后面还有可用的候选就改用后面的，没有就仍交给脚本处理。
- 全部失效时，专项跳过这一项或交给脚本自己的兜底（如 MAA 的剩余理智关卡），并写进日志。

### 2.9 权限

等级与归属的通用规则见 [access.md](access.md)。

- 选项源不写 `access` 时，取使用它的专项字段中最低的可见等级；没有专项字段使用时为 4。函数形式的守卫拿到 `OptionQuery.values`。
- 宿主把 `values.scriptId` / `values.accountId` 追加为归属条件：2 级只能按已授权的托管和账号查询。守卫自己写了归属时按守卫的。
- 专项选项源收到的 `values` 中，调用者无权修改的字段由宿主换成已保存的值，选项源不会收到伪造的宿主路径或设备名。
- 宿主内置选项源沿用它们所在作用域的守卫（`history.options` 按可访问的账号过滤，`access.*` 用访问管理的守卫，`queues.scripts` 用队列页的守卫）。
- 结果因人而异的选项源（`history.options` 只列出调用者能看的运行记录）必须是 `cache: false`，从 `context.actor` 取调用者。

### 2.10 可声明的例外

| kind | 含义 | 宿主怎么处理 | 当前用例 |
|---|---|---|---|
| `option.cloud` | 选项来自网络 | 登记检查：选项源写了 `cloud` 就必须有此例外且 `scope` 含选项源名；`context.fetch` 只放行 `cloud` 列出的主机；托管详情页的「选项来自网络」说明列出每条例外的 `summary` 和所访问的主机 | maa `maa.stages`（`api.maa.plus`）；maafw-projects `maafw.managed.release-assets`（即时型，GitHub） |
| `option.local-format` | 解析脚本的私有文件格式，脚本更新可能读不出来 | 登记检查同上（对应 `localFormat: true`）；读取失败时按 §2.5 用上次成功的结果并标为过期 | bettergi `tp.json`、首领路线文件名；src `args.json`；zenless Python 常量声明；maaend 专有选项名；mss "悬赏试炼关卡"；whimbox 包内资源；baah 流程键 |
| `option.hardcoded` | 脚本没有可读数据，列表写死在插件里 | 有 `fallback` 的选项源必须声明，`scope` 含选项源名；写死的静态 `options`（游戏内容，而非 MASC 自己的模式）也要声明，`scope` 写字段键 | maa 常驻关卡（兜底）；src 旧版关卡表（兜底）；okww 首领名 `echoBoss`；bettergi 合成台 / 冒险家协会地区（账号覆盖 `od_CraftingBenchCountry`、`od_AdventurersGuildCountry` 与队列编辑器） |

## 3. 迁移计划

不做数据迁移，也不留兼容层：所有字段的存储值不变；被取代的查询直接删除。

### 3.1 宿主

| 范围 | 改动 |
|---|---|
| server/fields.ts | `FieldOption` 加 `group` / `description` / `disabled`；`Field.allowCustom`；`OptionQuery`、`OptionResult`；`checkFields` 增加 §2.2 的检查 |
| server/option-sources.ts（新） | `OptionContext`、`OptionSourceSpec`、`CloudFetch`；解析输入、缓存（内存 + 磁盘）、指纹、并发合并、超时、兜底、云端读取；`checkSourcedValues` 的规则 |
| server/ui.ts | `optionSource` / `resolveOptions` / `checkSourcedValues`；构造参数用 `{ cacheDir, scripts }` 取代 `fieldOption`，`allowsHandler` 删除 `fieldOption` 分支 |
| server/builtin-plugins/webui.ts | 删除按专项 id 推断的 `fieldOption`；传入缓存目录与 `mas.scripts` 的取值函数 |
| server/adapters.ts | `AdapterSpec.optionSources`；`adapterFeature` 注入 `mas.ui` 并用 `spec.exceptions` 登记这些选项源 |
| server/script-manager.ts | 托管保存、账号保存、运行级覆盖在 `parseFields` 前调用 `checkSourcedValues`（运行级覆盖用 `keys`） |
| server/native-config.ts | `edit` 可写成 `{ fields, apply }`，`native.edit` 在 `apply` 前校验来源值 |
| server/profile-options.ts | 删除 `scopedProfileOptions`，新增 `profileSource` |
| server/targets.ts | `emulators.options`、`games.options` 改为 `cache: false` 选项源，失效的存量值改用 `context.selected` 列出并标 `disabled`、在 `description` 写原因；`emulators.instances` 缓存 30 秒（key 为模拟器 id） |
| server/workspace.ts | 删除 `selectedEmulatorId` / `selectedGameId`；`accounts.plans` 改为选项源；删除无人使用的 `scripts.options`、`scripts.adapters`；托管详情页列出 `option.cloud` 例外 |
| server/run-pages.ts、access-pages.ts、builtin-plugins/history.ts、native-config.ts | 各自的选项查询改为 `cache: false` 选项源，沿用原守卫 |
| 前端 | web/api.ts 新增 `options()`（校验返回格式）并转出新类型；WidgetSection.vue 按 §2.7 改；QueueEditorPage.vue 改用 `options()`；新文案进 locale.ts |
| SDK | 新入口 `server/option-sources`；`profile-options` 转出改为 `profileOption, profilesIn, profileSource`；版本升至 0.1.5 |
| 文档 | 本文；README.md 的 C6 行；ui.md §2.5 档案选项一节改指向本文 |

### 3.2 各插件

各插件的 `optionSources` 优先写在 `AdapterSpec` 里；"数据来自"一列是读取位置，key / watch 按 §2.5 给出。

| 插件 | 选项源 | 改动 |
|---|---|---|
| maa | `maa.profiles`（`profileSource`）；`maa.stages`（输入 `server`，`cloud: ['api.maa.plus']`，`fallback` 为常驻关卡，按"活动关卡 / 常驻关卡"分组，常驻关卡的开放日写进 `description`） | 删除 stage-options.ts 的自建请求和缓存及 `maa.stage.options`；编辑器用 `context.render` 的 `source: 'maa.stages'` + `allowCustom` 字段取代 `$stage` 伪字段，「剩余理智关卡」同样接入；声明 `option.cloud`、`option.hardcoded` |
| bettergi | `bettergi.profiles`、`bettergi.groups`（watch 对应目录）；新增 `bettergi.domains`（`tp.json`，按国家分组，`localFormat`）、`bettergi.strategies`（`User/AutoFight/` 文件名）、`bettergi.bosses`（`GameTask/AutoBoss/Assets/Pathing/` 的「<首领>前往.json」「<首领>键鼠前往.json」，watch 该目录，`localFormat`） | 账号覆盖「秘境名称」`od_DomainName` 改为 `select` + `bettergi.domains` + `allowCustom`；「通用战斗策略」`autoBossStrategyName` 改为 `select` + `bettergi.strategies` + `allowCustom`；队列编辑器的「秘境名称」「首领讨伐策略」同样用这两个选项源（`clearable`）；账号覆盖和队列编辑器的「首领名称」用 `bettergi.bosses` + `allowCustom`；声明 `option.local-format`，地区列表声明 `option.hardcoded` |
| hsr | `hsr.sra-profiles`（watch SRA 配置目录，引擎为 m7a 时不适用）；`hsr.m7a-accounts`（key 为 M7A 程序路径，ttl 5 分钟）；`hsr.account.{m7a,sra,combined}`、`hsr.accounts`（`cache: false`） | 删除 `scopedProfileOptions` 用法；任务列表是 MASC 的运行模式，保持静态 |
| src | `src.profiles`（watch `config/`）；新增 `src.stages.<relic,materials,ornament,echo,universe>`（读 `module/config/argument/args.json` 中 `Dungeon.Dungeon.Name`、`Ornament.Ornament.Dungeon`、`Weekly.Weekly.Name`、`Rogue.RogueWorld.World` 的 `option`，标签取 `module/config/i18n/zh-CN.json`，英文标签取同目录的 `en-US.json`，按副本类型分组；`localFormat`；`fallback` 为现有 src-stages.ts 的对应部分） | 账号「关卡覆写」各字段和原生设置表单改为 `source` + 静态哨兵项，原生设置编辑以 `{ fields, apply }` 登记，由宿主校验关卡；声明 `option.local-format`、`option.hardcoded` |
| okww | `okww.plans`（`cache: false`） | `okww.plans` 与 `okww.plan.options` 合并为一个选项源，"不绑定 / 新建"改为各字段的静态哨兵项；`echoBoss` 声明 `option.hardcoded`；序号字段保持数字，说明里写明是游戏 F2 列表从上到下第几项（脚本只认序号，也没有名称表） |
| oknte | `oknte.native.task-configs`、`oknte.config.files`（watch 目录）；`oknte.config.targets`、`oknte.plans`（`cache: false`） | `oknte.plan.options` 与 `oknte.plan.choices` 合并，哨兵项移到字段 |
| zenless | `zenless.instances`（数值）、`zenless.native.instances`（字符串，原生配置表单用）、`zenless.apps`（`localFormat`，ttl 10 分钟并 watch 应用目录） | 删除重复的 `zenless.native.apps`，原生表单改用 `zenless.apps`；声明 `option.local-format` |
| maaend | `maaend.instances`；`maaend.opt.<名称>`（watch `interface.json`，`localFormat`，武器、采集路线按组返回 `group`）；`maaend.native.tasks`；`maaend.plans`（`cache: false`） | 三个计划表选项源合并，`Fixed` / `Native` 移到字段静态选项；声明 `option.local-format` |
| maafw、m9a、mss | `<id>.controllers` / `.resources` / `.presets` / `.tasks` / `.options`（schema），key 为项目目录 + 控制器 + 资源，watch 项目读取的全部文件（托管副本记录、`interface.json`、它 `import` 的片段和翻译文件）；项目带 `en_us` 翻译时一并给出英文标签；mss 另有 `mss.tribulation-stages`（`localFormat`） | 三个插件的 shared/maa 保持一致：`maaOptionSources(id, supportsTask)` 写进 `AdapterSpec.optionSources`，`registerMaaTaskQueue` 只登记编辑器和唯一的 `<id>.task-queue.catalog`（输入按 `OptionContext.config` 的规则叠加）；删除全部 `<id>.account.*` 副本，账号字段直接用同名选项源（`sourceBy: 'scriptId'`，账号上的控制器、资源作为 `sourceInputs`）；mss 在自己的 spec 里加 `mss.tribulation-stages` 并声明 `option.local-format` |
| maafw-projects | `maafw.managed.options`、`.revisions`（`cache: false`）；`.release-assets`（即时型云端） | `ui.optionSource` 登记，`release-assets` 带 `option.cloud` 例外 |
| whimbox | `whimbox.native.steps`（watch 原生配置文件）；`whimbox.account.settings`（`output: 'schema'`，watch 三个资源文件，`localFormat`） | 声明 `option.local-format` |
| baah | `baah.profiles`（`profileSource`，守卫带 `scriptId`）；`baah.pipelines`（`localFormat`） | 删除 `baah.account.profiles`，账号 `profile` 改为 `select` 加 `source: 'baah.profiles'`；`baahPipelines` 不再吞掉错误；声明 `option.local-format` |
| appearance | `theme.options`（`cache: false`） | 改为 `ui.optionSource` |
| 用到新 API 的插件 | — | `@auto-mas/plugin-sdk` 升至 `~0.1.5`，`@auto-mas/runtime` 升至 `^0.11.6` |

## 4. 将来 / 待定

1. **按天变化的选择**：M7A 的副本类型和副本名（`instance_names.json`）、BetterGI 每周秘境、MAA 备选关卡等"今天刷什么"，连同写入脚本的方式归 C7 计划表；届时它们的选项源按本契约登记。
2. **OK-WW 序号的名称**：OK-WW 的无音区、凝素领域、周常首领等只认游戏 F2 列表里的序号，它的代码和翻译文件里都没有名称表。上游提供数据文件后再接入。

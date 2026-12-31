# C2 声明式界面契约

> 所属契约体系与例外原则见 [README.md](README.md)。
> 状态：已实现（宿主与各插件，2026-12-16）。下文接口以代码为准。
> 目标读者：宿主（server/、web/、packages/plugin-sdk）与所有专项适配插件（external/plugin-*）的维护者。

## 0. 一句话

**专项用 `Field` 声明设置项，由宿主统一渲染、统一校验，浏览器和服务端用同一份规则。** 内容要到运行时才知道的子表单和任务队列也用声明式：插件登记表单源，宿主绘制（§2.6）。现有组件做不到又确实需要的，给宿主补一种通用的声明式组件，再由插件声明使用；插件不能自带字段编辑器，本契约也没有可声明的例外。

## 1. 用途

托管、账号、运行、队列等各层设置用同一套字段声明。本契约规定字段怎么声明、怎么渲染、怎么校验，插件不为表单单独写前端。

## 2. 契约

### 2.1 设置层级

| 层级 | 作用范围 | 声明在哪里 | 存在哪里 | 谁渲染 | 谁校验 |
|---|---|---|---|---|---|
| 插件配置（用户级） | 整个插件 | 插件组件的 `Config`（Schemastery） | `plugin-config` 集合，整体加密（`server/app.ts:285`、`:589`） | 全局设置里该插件的标签页（`plugin-config` 组件，§2.7） | Schemastery |
| 插件设置页 / 面板表单（用户级） | 插件自管 | `mas.settings.section`、`ui.panel` 里的 `form` 组件，字段是 `Field` | 插件自己的存储 | `WidgetSection` | 前端按本契约即时校验；服务端由宿主在动作执行前自动校验（§2.4） |
| 托管级 | 一个托管 | `AdapterSpec.scriptFields`、`scriptSections` | `scripts` 集合的 `adapterConfig`（`script-manager.ts:238`） | 托管编辑页（`server/workspace.ts`） | 宿主 `parseFields` → 密封密码（C5）→ `spec.prepare` |
| 账号级 | 托管下的一个账号 | `AdapterSpec.accountFields`、`accountSections` | `accounts` 集合的 `accountConfig`（`script-manager.ts:334`） | 账号编辑页 | 宿主 `parseFields` → 密封 → `prepareAccount` → `validateAccount` |
| 运行级 | 一次运行 | 不另外声明：`scriptFields` 中除 `hostpath` 和受保护字段外都可临时覆盖；覆盖当前隐藏的字段会报错 | 不保存，只进本次运行快照 | 无界面：`scripts.run` 的 `overrides.config`、工作流（JSON 输入写入专项唯一的 `json` 字段） | 宿主 `parseFields`（与托管级同一套） |
| 队列级 | 一个队列 | `mas.queue-extensions` 的 `register(pluginId, fields)` | `queues` 集合的 `extensions[pluginId]`（`server/queue-config.ts`） | 队列编辑页的扩展设置 | `QueueExtensions.write` → `parseFields` |
| 工作流节点 | 一块积木 | `WorkflowNodeSpec.fields` / `variants`（Schemastery） | 工作流程序 | Blockly 积木 | Schemastery |
| 计划 | 按天变化的槽位 | 现为宿主 `plans`，C7 改为 `plannable` 字段 | `plans` 集合 | 计划编辑页 | 归 C7，复用本分册的字段与校验 |

规则：

1. **宿主不合并层级。** 运行时专项拿到的是 `script.adapterConfig`（托管级，含运行级覆盖）和 `script.accountConfig`（账号级），两者键名各自独立，由专项决定谁优先（`server/execution.ts:103`）。
2. **同一个设置只放一层。** 账号之间会不同的放账号级；整台机器只需设一次的（程序路径、更新通道）放托管级；与托管无关、整个插件共用的放插件配置。不要在托管和账号上各放一个同名字段再自己合并。
3. **插件配置和工作流节点继续用 Schemastery**（[README.md](README.md) §2 第 1 条）。`json-object` 字段可以用 `source` 返回一份 `SchemaNode`，由宿主渲染成子表单，这是两套模型之间唯一的桥。
4. 队列扩展字段只允许 `text`、`number`、`boolean`、`select` 四种 `kind`，分组用 `section`。

### 2.2 字段模型

`Field` 和条件表达式定义在一个不依赖 Node 的新模块 `server/fields.ts`。服务端用 `./fields.ts` 引入，前端用 `../server/fields` 引入（和 `web/App.vue` 引 `../server/builtin-sources` 的方式相同），SDK 以 `@auto-mas/plugin-sdk/server/fields` 导出，`server/ui.ts` 和 `web/api.ts` 只做转出。

```ts
// server/fields.ts（浏览器和服务端共用，不得引入 node:*）
export type FieldScalar = string | number | boolean

/** 宿主内置的字段种类，插件不能新增。 */
export type FieldKind =
  | 'text' | 'textarea' | 'password' | 'number' | 'boolean'
  | 'select' | 'multiselect' | 'hostpath' | 'color'
  | 'file' | 'archive' | 'upload' | 'json-object' | 'json'
  | 'form' | 'list'

export type FieldOption = { label: string; value: FieldScalar }

/** 字段下方的按钮，见 §2.6。 */
export type FieldAction = { id: string; label: string; confirm?: string }

export type FieldCondition =
  | { key: string; equals: FieldScalar }
  | { key: string; in: readonly FieldScalar[] }
  | { not: FieldCondition }
  | { and: readonly FieldCondition[] }
  | { or: readonly FieldCondition[] }

/** 所有种类都有的属性。 */
type FieldBase = {
  key: string
  label: string
  /** 字段下方的按钮：运行动作、显示它返回的 message、重读选项，不改字段的值。 */
  actions?: FieldAction[]
  /** 交给选项源、表单源和 actions 的表单键；sourceBy 为空时字段隐藏。 */
  sourceBy?: string; sourceInputs?: string[]
  required?: boolean
  default?: unknown
  /** 覆盖字段：留空沿用脚本中的设置，值是留空时的占位文字；不能与 default、required 同用，见 isolation.md §7.2。 */
  inherit?: string
  hint?: string
  section?: string
  visibleWhen?: FieldCondition
  /** 可由计划按天覆盖，见 plans.md。password、file、archive、upload 不可以。 */
  plannable?: boolean
  /** 能修改、能查看的最低等级，见 access.md。 */
  level?: AccessLevel; readLevel?: AccessLevel
  /** 由宿主填写，声明时不要写。 */
  readonly?: boolean
}

/** 某一种字段：FieldBase + kind + 下表中该种类的专有属性。其他种类的属性只能读到 undefined，写了就是类型错误。 */
export type FieldOf<K extends FieldKind> = /* … */
/** 按 kind 区分的联合类型。kind 缺省为 'text'。 */
export type Field = FieldOf<FieldKind>
/** 去掉 key 和 label 的字段，供 `(key, label, extra: FieldExtra = {}): Field => ({ key, label, ...extra })` 这类辅助函数使用。 */
export type FieldExtra = /* … */
```

专有属性：

| 属性 | 可用的 kind | 说明 |
|---|---|---|
| `min`、`max`、`step` | `number` | |
| `maxLength` | `text`、`textarea`、`password`、`hostpath`、`form`、`list` | |
| `pattern`、`patternHint` | `text`、`textarea`、`password` | 整段匹配的正则源码（不带斜杠，按 'u' 标志编译）；不匹配时显示的说明，例如「形如 127.0.0.1:16384」 |
| `options`、`allowCustom` | `select`、`multiselect` | |
| `ordered` | `multiselect` | `false` 时不能调整顺序 |
| `source` | `select`、`multiselect`、`json-object` | 选项源，见 [options.md](options.md) |
| `form` | `form`、`list`（必填） | 已用 `ui.formSource` 登记的表单源名，见 §2.6 |
| `directory` | `hostpath` | 选择目录 |
| `upload` | `upload`（必填） | 接收文件的路由 |
| `accept`、`maxBytes` | `upload`、`file`、`archive` | |
| `saved`、`reveal` | `password` | 已保存标记和查看入口（C5 §2.5）。宿主保存的字段由宿主填写，插件自己密封的字段在已保存时自己写；`reveal` 只下发给 4 级及以上 |

这张表在代码里只有一份（`server/fields.ts` 的 `kindProperties`），类型和 `checkFields` 都由它得出。`kind` 由变量决定的字段，先按 `kind` 分支再写专有属性，不要用类型断言绕过。

#### 种类注册表

宿主在 `server/fields.ts` 用一张表登记每种 `kind` 的值形状、校验和控件宽度，服务端和前端都从这张表取规则：

```ts
type KindRule = {
  /** 表单里占满一行。 */
  wide?: boolean
  /** 检查非空值。返回中文错误，合法时返回 undefined。 */
  check(value: unknown, field: Field): string | undefined
  /** 把合法值转成存储形状（如 json 统一存为 JSON 文本）。缺省原样保存。 */
  normalize?(value: unknown): unknown
}
export const fieldKinds: Readonly<Record<FieldKind, KindRule>>
```

| kind | 值 | 控件 | 校验（`check`） |
|---|---|---|---|
| `text` | 字符串 | 单行输入 | 字符串；`maxLength`；`pattern` |
| `textarea` | 字符串（宽） | 多行输入 | 同 `text`；也接受字符串数组（沿用 `pickFields` 现有行为），以及普通对象：按 `JSON.stringify` 的文本检查长度和格式，存为该 JSON 文本（供 API、工作流直接传结构化值） |
| `password` | 字符串，或宿主密封后的 `{ $sealed }` | 密码框 | 同 `text`；已密封的值不再检查（C5） |
| `number` | 有限数字 | 数字框，传 `min` / `max` / `step` | `min`、`max`；有 `step` 时须是 `(min ?? 0) + k·step`（容差 1e-9） |
| `boolean` | 布尔 | 开关 | 布尔 |
| `select` | 标量 | 下拉 | 标量；有静态 `options` 且没有 `source` 时必须是其中之一 |
| `multiselect` | 字符串数组（宽） | 多选，可排序 | 字符串数组（也接受逗号、换行分隔的文本，沿用 `textList`）；静态选项同上逐项检查 |
| `hostpath` | 字符串 | 主机路径选择器，`directory` 选目录 | 单行，不含控制字符；`maxLength`。是否存在、是否绝对路径由专项在 `prepare` 里判断（有的字段允许填 PATH 里的命令名） |
| `color` | `#RRGGBB` | 取色器 + 文本 | `/^#[0-9a-f]{6}$/iu` |
| `file` | JSON 文本 | 选择 .json 文件，浏览器读取 | 能解析为 JSON；不超过 `maxBytes`（默认 8 MiB） |
| `archive` | base64 文本 | 选择 .tgz | base64 字符集；解码后不超过 `maxBytes`（默认 8 MiB） |
| `upload` | 上传令牌 | 分块上传到 `upload` 动作 | 1–128 个 `[\w-]` 字符；声明时必须有 `upload` |
| `json-object` | JSON 对象（宽） | 有 `source` 返回 `SchemaNode` 时为子表单，否则为 JSON 文本 | 对象，或能解析为对象的文本；存为格式化的 JSON 文本 |
| `json` | 任意 JSON 值（宽） | JSON 文本 | 能解析为 JSON 的文本，或任意可序列化的值；存为 JSON 文本 |
| `form` | JSON 对象文本（宽），只含改动过的项 | 表单源描述的子表单（§2.6） | 对象，或能解析为对象的文本；`maxLength`；存为 JSON 文本 |
| `list` | JSON 数组文本（宽） | 表单源描述的列表，可添加、排序、逐项配置（§2.6） | 数组，或能解析为数组的文本；`maxLength`；存为 JSON 文本 |

`json` 是新增的种类，用来取代宿主对 `nodeInput` 键名的硬编码。工作流的「运行托管」积木带输入时，宿主把输入编码为 JSON 文本，作为运行级覆盖写入该专项**唯一**一个可覆盖的 `json` 字段（`ScriptManager.jsonInputField`），和 `scripts.run` 的覆盖走同一套校验；没有或有多个 `json` 字段的专项不接受输入。「调用已发布节点」积木运行的是宿主内部合成的 node-module 托管，不经过此规则。

#### 声明检查

`checkFields(fields)` 在登记时运行（`AdapterCatalog.register`、`QueueExtensions.register`），发现问题直接抛错：

- 未知 `kind`；同一列表里 `key` 重复。
- 专有属性写在了不支持它的种类上（见上面的表），例如 `min` 写在 `text` 上；`upload` 种类没有写 `upload`。
- `form` / `list` 种类没有写 `form`；`actions` 缺少 `id` 或 `label`。
- 没有 `source`、`form`、`actions` 却写了 `sourceBy` / `sourceInputs`。
- `pattern` 不是合法正则；`min > max`；`step <= 0`。
- `visibleWhen` 在同一列表内形成环。条件引用列表外的键是允许的（见下文"上下文"）。

### 2.3 条件表达式（`visibleWhen`）

- `{ key, equals }`：有效值等于 `equals`。有效值是数组（`multiselect`）时，表示数组包含它。
- `{ key, in }`：有效值是 `in` 中之一。有效值是数组时，表示两者有交集。
- `{ not }`、`{ and }`、`{ or }`：逻辑非、与、或。空 `and` 为真，空 `or` 为假。
- 现有的 `{ key, equals }` 写法照常有效，不用改。表格行操作的 `rowActions[].visibleWhen` 用同一类型，按行数据求值。

**有效值**（服务端和前端必须完全一致）：

1. 键是本表单的字段：
   - 字段**可见**：取提交值或编辑中的值；为空时取 `default`；`boolean` 再为空时取 `false`，带 `inherit` 的 `boolean` 除外（视为没有值）。
   - 字段**隐藏**：视为没有值（`undefined`）。这样"总开关关闭 → 子开关隐藏 → 孙字段也隐藏"自然成立，maaend 的问题随之消失。
2. 键不是本表单的字段：取上下文。前端的上下文是 `{ ...initial, ...fixed }`；服务端的上下文是提交的整份输入（前端提交时已经并入 `fixed`）。因此**条件只能引用本表单的字段或 `fixed` 里的键**，不要引用只出现在 `initial` 里的键。
3. 字段声明了 `sourceBy`，而 `sourceBy` 指向的值为空时，字段隐藏（沿用 `WidgetSection.vue:69` 的现有行为，服务端补上同样的判断）。

```ts
export function evaluateCondition(condition: FieldCondition, lookup: (key: string) => unknown): boolean
/** 按上面的规则算出当前可见的字段，保持声明顺序。 */
export function visibleFields(fields: readonly Field[], values: Readonly<Record<string, unknown>>,
  context?: Readonly<Record<string, unknown>>): Field[]
```

选项源返回 `null`（"此字段不适用"，`WidgetSection.vue:440`）只影响前端显示，服务端不会为了校验去重新查询选项源。所以返回 `null` 的选项源对应的字段不要设为必填。

### 2.4 校验

#### 规则

- 只声明服务端已经强制的约束。插件的 `prepare` / `validateAccount` 强制的范围、长度、格式，同样写到字段的 `min` / `max` / `step` / `maxLength` / `pattern` 上。
- 给原来常显的字段加更严的 `visibleWhen` 前，先确认隐藏时存默认值不会覆盖用户的设置。
- 只校验**可见**字段。隐藏字段不检查必填和约束，保存时也不保留提交值，只在有 `default` 时存默认值。这与现在"前端不提交隐藏字段、服务端补默认值"的结果相同。
- 空值（`undefined`、`null`、空白字符串、空数组）只检查 `required`；非空值交给种类注册表的 `check`。
- 字段有 `form` 时，先做 `kind` 的基础校验，再调用表单源的 `parse`（§2.6）。
- 静态选项的成员检查只在字段**没有** `source` 时进行。来自选项源的取值、自定义输入和存量值失效的处理归 C6。

#### 中文错误

| 情况 | 文案 |
|---|---|
| 必填为空 | `请填写{label}` |
| 不是数字 | `{label}需要数字` |
| 小于 min / 大于 max | `{label}不能小于 {min}` / `{label}不能大于 {max}` |
| 不符合 step | `{label}必须是 {step} 的整数倍`（有 `min` 时为"必须从 {min} 起按 {step} 递增"） |
| 超长 | `{label}不能超过 {maxLength} 个字符` |
| 不匹配 pattern | `{label}格式不正确：{patternHint}`；没有 `patternHint` 时为 `{label}格式不正确` |
| 不在选项里 | `{label}的选项无效：{value}` |
| 类型不对 | `{label}需要开关状态`、`{label}需要文本`、`{label}需要 JSON 对象`、`{label}不是有效的 JSON`、`{label}需要 #RRGGBB 格式的颜色` 等 |
| 文件超限 | `{label}不能超过 {n} MiB` |

#### 接口

```ts
// server/fields.ts
export type FieldIssue = { key: string; message: string }

/** 单个非空值的种类与约束检查。 */
export function fieldIssue(field: Field, value: unknown): string | undefined

/** 整张表单：先算可见字段，再查必填和约束。前端用它做即时反馈，服务端用 parseFields。 */
export function formIssues(fields: readonly Field[], values: Readonly<Record<string, unknown>>,
  context?: Readonly<Record<string, unknown>>, options?: { kept?: (field: Field) => boolean }): FieldIssue[]

/** 校验失败时抛出，带字段键，前端据此把错误标在对应字段下。 */
export class FieldError extends Error {
  readonly field: string
}

/**
 * 服务端：校验并整理一张表单的值，返回要保存的对象。取代 script-manager 的 pickFields 和 overrideValue。
 * - 已密封的密码值原样保留；
 * - 可见字段：空值取 default，非空值经 check / normalize，有表单源的再经它的 parse；
 * - 隐藏字段：只保存 default。
 * 第一处错误抛 FieldError。
 */
export function parseFields(fields: readonly Field[], input: Readonly<Record<string, unknown>>, options?: {
  context?: Readonly<Record<string, unknown>>
  /** 宿主传 `field => ui.hooksFor(field)`。 */
  hooks?: (field: Field) => Pick<FieldHooks, 'parse'> | undefined
}): Record<string, unknown>
```

- 宿主在自己管存储的地方自动调用 `parseFields`：托管、账号保存，运行级覆盖，队列扩展。
- 运行级覆盖：覆盖值先过 `fieldIssue`，再把「已保存配置 + 覆盖」整体交给 `parseFields`；覆盖了按合并结果隐藏的字段时抛 `FieldError`（`临时覆盖配置项当前不适用：{key}`），不会被默默换成默认值。
- 按等级保存：宿主先用 `mergeFields` 把提交值与存储值合并，越级字段报 `FieldError`，未提交的隐藏字段保留原值；表单源实现了 `level` 的字段再经 `level.merge` 合并；合并后的完整值一起进入上面的流程。管理员与用户走同一个入口（见 [access.md](access.md) §2.3）。
- 已保存的值会在下次保存时再次经过 `parse`（表单把存储值原样带回提交），所以 `parse` 必须幂等：对自己的输出再调用一次，结果不变。
- API 层（`server/app.ts:1600`）遇到 `FieldError` 时在响应里附带 `field`。前端 `ApiError` 带上 `field`，`WidgetSection` 把错误显示在对应字段下，不再只显示在表单底部。遇到 `StaleFormError`（打开表单后内容被别人改过）时返回 409，控制台随即刷新页面数据并保留本人改动的项。

#### 插件自管表单的自动校验

插件自己保存的表单（设置页、面板、专项详情页、动态页面），宿主在动作执行前按表单的字段校验提交值，第一处错误抛 `FieldError`。控制台、工作流和 MCP 走同一处（`UiRegistry` 登记动作时包一层），插件不用再调用 `parseFields`。

宿主这样找到动作对应的表单：

1. 登记动作时在 `access.forms` 里写明的字段。页面由 `ui.pageRoutes` 按请求生成时，宿主看不到里面的表单，要在这里声明：

   ```ts
   ui.scope(ctx, undefined, {}, { 'x.save': save }, { level: 4, forms: { 'x.save': input => fieldsOf(input.id) } })
   ```

   值是 `Field[]`，或按提交内容返回 `Field[]` 的函数；返回 `undefined` 表示不校验。
2. 没有声明时，在已登记的页面、面板、替代内容，以及输入中 `scriptId` 所指托管的 `detailComponents` 里，找提交到该动作的 `form` 组件。只有**恰好一张**表单对应该动作时才校验；动作同时用于表格行操作、开关、字段按钮，或有几张不同的表单时，不自动校验，插件用 `forms` 声明或自己检查。

校验内容：

- 可见字段的必填、种类和约束，以及表单源的 `parse`。提交值就是条件的上下文，`fixed` 里的键照常可用。
- 调用者看不到或不能修改的字段不检查。表单里有字段对调用者隐藏时，不检查必填，因为条件可能依赖看不到的值。
- 标了 `saved` 的密码留空、又没有列在 `$clearSecrets` 里时，不算未填。
- 通过后，非空的可见字段换成规范化后的值（`json-object` 存为文本等）；空值、隐藏字段和未声明的键原样交给动作，不补默认值。

自动校验不查询选项源，也不检查「确认」开关、权限和业务规则，这些仍由动作负责。

#### 前端即时反馈

- `WidgetSection` 用 `visibleFields` 取代自己的 `applicableFields`；字段值变化时对该字段运行 `fieldIssue`，提交前运行 `formIssues`。选项源只在其来源、`sourceBy`、`sourceInputs` 的值变化时重新查询（按文本比较），编辑无关字段不会触发查询。
- 前端或服务端把错误标到字段上时，表单顶部的提示（`role=alert`）同时显示"请检查标红的字段"，并把第一个出错的字段滚动到视野内、移入焦点。
- 数字框传 `min` / `max` / `step`；文本框传 `maxlength`；`select` 的必填沿用现有"不可清空"。
- `RowActionButtons.vue`、`QueueEditorPage.vue` 改用同一个 `evaluateCondition` / `visibleFields`；队列编辑页用 `formIssues` 检查扩展字段（含必填），错误显示在字段下，有错误时不能保存。
- 宽字段由种类注册表的 `wide` 决定，不再写死种类名单（`WidgetSection.vue:604`）。

### 2.5 共享控件：原生配置与档案选项

两组被大量复制的代码收进宿主，SDK 以新入口导出。插件改为引入后删除自己的副本。

#### 原生配置的备份、恢复与编辑

```ts
// server/native-config.ts → @auto-mas/plugin-sdk/server/native-config
export type NativeConfigurationSource = {
  root: string                // 安装目录
  directory: string           // 配置目录，须在安装目录内
  file?: string; files?: string[]
  /** 一并备份、恢复的其他目录里的文件，键名不能和主配置重复。 */
  extras?: { directory: string; file: string }[]
  open?: false; confirmOpen?: boolean
  command: string; args?: string[]; additionalPrograms?: string[]; cwd?: string
}

export function registerNativeConfiguration(ctx: Context, dataDir: string, adapter: string,
  resolve: (config: Input, input: Input) => Promise<NativeConfigurationSource>,
  edit?: (contents: string, input: Input, filename: string) => string,
  describe?: (files: Record<string, string>) => { label: string; value: string | number }[]): void

export function nativeConfigurationComponents(adapter: string, script: Script,
  options?: { open?: false; confirmOpen?: string }): Component[]

export function readNativeConfigurationFile(source: Pick<NativeConfigurationSource, 'root' | 'directory'> & { file: string }): Promise<string>

/** 运行前或进出编辑页时归档当前原生配置；内容与最近一份相同则跳过。 */
export function archiveNativeConfiguration(adapter: string, config: Input, input: Input, reason: string):
  Promise<{ created: boolean; date?: string }>
```

- 以 baah 的超集版本为准，签名与现有副本相同，迁移只需改引入路径。
- 注册的查询和动作不变：`<adapter>.native.info`、`.snapshots`（C6 起为 `cache: false` 选项源）、`.open`、`.backup`、`.restore`，传了 `edit` 时有 `.edit`，传了 `describe` 时有 `.preview`。
- 备份仍存在 `native-config-backups` 集合、用 `CredentialVault('plugin')` 加密，归属哈希算法不变，**现有备份照常可读，不需要迁移**。
- 对原来六份旧版副本的使用者，行为有三处变化：内容与最近一份相同时不重复备份（手动备份会提示"未重复保存"）；每个配置目录只保留最近 10 份；列表按时间倒序。
- Windows 进程空闲检查用宿主的 `server/native-program.ts`，与专项共用一份实现。

#### 档案选项

档案选项已并入选项源契约，见 [options.md](options.md) §2.3：`profileOption`、`profilesIn` 签名不变，`scopedProfileOptions` 删除，改用 `profileSource` 登记选项源，按托管取配置、核对归属由宿主的 `OptionContext` 完成；权限由选项源的 `access` 决定，缺省值见 [options.md](options.md) §2.9。

#### 任务队列

宿主提供两种任务队列，都由表单源描述（§2.6），插件不带浏览器代码：

- 脚本里已有一份固定的任务清单，只排序和开关：`form` 字段的 `tasks` 块。BetterGI 一条龙、OK-NTE 用它。
- 任务可以重复添加，每项有自己的设置：`list` 字段。MaaFramework 系（maafw、m9a、mss）用它，每项带 ProjectInterface 选项。

### 2.6 表单源

字段写死不了内容时（配置项随脚本版本、所选档案或项目变化），用种类 `form` 或 `list`，由插件在服务端描述内容，宿主绘制、即时校验、处理手机布局和只读：

```ts
// server/ui.ts
/** 字段值的服务端钩子。 */
export type FieldHooks = {
  /** 在种类的基础校验之后调用：不合法时抛中文错误，否则返回要保存的值。 */
  parse?(value: unknown, field: Field): unknown
  /** 值里混有不同等级的内容时实现，例如 JSON 文本里夹着设备设置。不实现时整个值按字段的 level 处理。 */
  level?: {
    /** 把存储值转成 `level` 级调用者看到的值；不能展示时抛错，宿主不下发该字段。 */
    read(stored: unknown, level: AccessLevel): unknown
    /** 把 `level` 级调用者提交的值与存储值合并；不合法时抛错。 */
    merge(submitted: unknown, stored: unknown, level: AccessLevel): unknown
  }
}

export type FormSourceSpec = FieldHooks & { access?: UiGuard<Input> } & (
  | { kind: 'form'; load(values: Input, actor?: AccessPrincipal, isCurrent?: () => boolean): FieldForm | Promise<FieldForm> }
  | { kind: 'list'; load(values: Input, actor?: AccessPrincipal, isCurrent?: () => boolean): FieldList | Promise<FieldList> })

class UiRegistry {
  /** 登记表单源 `name`，同时是同名查询；名字重复时抛错，作用域释放时注销。 */
  formSource(ctx: Context, name: string, spec: FormSourceSpec): void
  /** 登记密文源，供密码字段的 `reveal` 使用，见凭据契约 §2.5。 */
  secretSource(ctx: Context, name: string, spec: SecretSourceSpec): void
  /** 字段的服务端钩子，来自它的表单源。 */
  hooksFor(field: Field): FieldHooks | undefined
}
```

```ts
// server/field-forms.ts → @auto-mas/plugin-sdk/server/field-forms（浏览器和服务端共用）
export type FieldForm = {
  /** 随改动一起提交。重新读取后不同，说明未保存的改动已经对不上，宿主丢弃它们。 */
  revision?: string
  /** 「重新读取」按钮的文字；不写就没有这个按钮。 */
  reload?: string
  blocks: FormBlock[]
}
export type FormBlock =
  | { type: 'fields'; key: string; title?: string; description?: string; collapsed?: boolean
      fields: Field[]; values?: Record<string, unknown>
      status?: string                              // 整块总开关的字段键，标题旁显示它的状态
      overrides?: { hint: string; reset: string } } // 覆盖模板时：改动过的字段的标注、整块还原按钮的文字
  | { type: 'tasks'; key: string; title?: string; description?: string; empty?: string
      items: { id: string; label: string; enabled: boolean; description?: string }[] }
  | { type: 'notice'; text: string; tone?: 'info' | 'success' | 'warning' | 'error' }
  | { type: 'actions'; items: FormAction[] }
export type FormAction = {
  id: string; label: string; input?: Record<string, unknown>
  fields?: Field[]                                 // 显示在按钮旁，必填项填好才能点
  confirm?: string; primary?: boolean; disabled?: boolean
}

export type FieldList = {
  types: { name: string; label: string; description?: string; copies?: number; fields?: ListItemField[] }[]
  notice?: { text: string; tone?: 'info' | 'success' | 'warning' | 'error' }
  max?: number        // 最多几项
  rename?: number     // 可改名，值是名称的最大长度
  toggle?: boolean    // 每项可单独停用
  empty?: string
  fills?: { label: string; items: ListItem[] }[]   // 列表为空时的一键填入
}
/** 可以同时写 `inherit` 和 `default`：留空沿用，条件按 default 求值。 */
export type ListItemField = Field & {
  path?: string[]        // 值在该项 options 里的位置，缺省为字段键
  allowEmpty?: boolean   // text、multiselect：可以特意存空值，与留空沿用不同
}
```

存的值：

- `form`：`{ revision?, [块的 key]: { [字段键]: 值 } | [{ id, enabled }] }`，只含与读到的 `values` / `items` 不同的项。从没改过时是空文本，已保存的改动全部撤回后是 `{}`。
- `list`：`[{ name, enabled?, label?, options? }]`，`name` 是 `types` 里的名字，没有项时是空文本。

规则：

1. 表单源名以插件 id 开头，例如 `maa.task.settings`、`bettergi.queue`、`maafw.task-queue`。它就是一个查询，`access` 与查询同规则（缺省 4 级）；字段给 2 级用户看时，表单源也要放开到 2 级。
2. `load` 收到字段 `sourceBy` / `sourceInputs` 指定的本表单的值，以及表单的 `scriptId` / `accountId`。`sourceBy` 指向的值为空时不读取；这些值变化后自动重读。
3. 宿主检查 `load` 返回的内容，写错时该查询直接报错。块的 `key` 不能重复，也不能叫 `revision`。
4. 子表单里只能用 `text`、`textarea`、`number`、`boolean`、`select`、`multiselect`、`color`、`json`，`list` 里还能用 `password`；不能再嵌套 `form` / `list`，也不能用 `actions`。
5. `list` 里的密码由插件在保存时（`prepare` / `prepareAccount`）密封，值里只留引用；`load` 和存储值都不得带明文。要让管理员能重新查看时，类型的密码字段写 `reveal: { source }`：控制台自己判断哪一项已保存，并把该项存储的引用作为 `input.value` 传给密文源（C5 §2.5）。
6. **浏览器的检查只是即时反馈。** 提交的值可能是任何符合种类的 JSON，插件必须在 `parse`、`prepareAccount` 或动作里按自己的格式再校验一次。`parse` 必须幂等（§2.4）。
7. 读写脚本配置格式的代码留在插件服务端，宿主不认识任何专项的格式。直接改脚本文件的表单用文件内容的摘要作 `revision`，保存时核对，对不上就报错，不覆盖别人刚保存的内容。
8. 服务端需要读懂或改写这些值时，用 `field-forms` 导出的 `formChanges`、`changesRevision`、`blockTasks`、`listItems`、`listText`、`itemValue`、`setItemValue` 等函数，不要自己再写一份。

`FormAction` 和字段的 `actions` 都运行普通动作，权限由动作自己的 `access` 决定，调用者无权运行的字段按钮不下发。字段按钮收到该字段 `sourceBy` / `sourceInputs` 的值和表单的 `scriptId` / `accountId`，完成后重读选项但不改字段的值，例如 BAAH 的「生成推荐配置」生成档案后，由用户自己选中。表单按钮另外收到 `input` 和 `fields` 的值，完成后重读表单。

当前用例：

| 专项 | 字段 | 声明 |
|---|---|---|
| maa | 账号 `taskSettings` | `form`，按任务分组的 `fields` 块；以脚本配置为模板时带 `overrides`，原生模式另有「用 MAA 编辑」和恢复备份按钮 |
| bettergi | 详情页 `queue` | `form`，`tasks` 块加各设置块 |
| oknte | 详情页 `configPatch`、共享配置表单 | `form`，字段按所选配置文件生成 |
| maafw、m9a、mss | 托管和账号 `taskQueue` | `list`，每项的字段来自 ProjectInterface |
| baah | 账号 `profile` | 普通 `select` 加 `source`，生成推荐配置用字段的 `actions` |

宿主里不出现任何专项的插件 id 或专项值格式。托管编辑页的附加链接由 `AdapterSpec.links` 声明（maafw、m9a、mss 用它链到 maafw-projects 的项目预览）。

### 2.7 插件设置页

「全局设置」为每个已启用的插件自动生成一个标签页，插件不为此写页面。「插件管理」只管启停、详情、依赖和版本，不显示配置表单。

1. **标签页**：地址是 `/settings?tab=plugin-<插件 ID>`（ID 里的其他字符换成 `-`），标签和卡片标题是插件名称，用户重命名后跟着变，页面说明是插件的 `description`。排在 `section` 登记的分组之后，顺序与插件列表一致。
2. **内容**：插件声明的 `Config` 生成一张 `plugin-config` 卡片，`ui.panel` 登记的面板依次排在后面。面板用 `tab` 分了页签时，配置卡片放进最后的「设置」页签。标签按插件管理里的分组排在侧边导航里，窄屏换成下拉框。两样都没有的插件（包括空的 `Schema.object({})`）没有标签页。
3. **不重复显示**：某个分组里已有这个插件的 `plugin-config`，就不再生成配置卡片（通知渠道在「通知」里）；分组声明了 `pluginId`，就不再显示它的面板。
4. **停用的插件**没有标签页，启用前要填的配置在「插件管理」的插件详情里填写。没有设置服务时，已启用的插件也在那里显示配置和面板。
5. **字段标题**依次取 `meta.title`、`description` 的第一句、键名。第一句指第一个「。」「；」「：」或换行之前的文字，不超过 28 个汉字宽（英文按半个算）才当标题，其余文字显示在控件下方。过长时先去掉句末括号里的说明再比。所以 `description` 先写名称，再写说明，例如「HTTP(S) 代理。留空直连。」。
6. **分栏**：有标题的 `Schema.object` 和 `Schema.intersect` 各成员显示为带标题的分栏，其余字段按宽度排成一列或两列，列表、表格和多行文本占整行。
7. 有未保存的修改时，换标签或离开页面要先确认。

链接到插件的设置时用上面的地址；插件可能停用时链接到 `/plugins?plugin=<插件 ID>`，详情里有「打开设置」。实现：`SettingsService.plugins`（`server/settings.ts` 与设置插件）、`web/SettingsPluginConfig.vue`、`web/schema-label.ts`。

### 2.8 页面组件与布局

声明式页面是一串 `Component`。版式由宿主决定，插件只声明内容和下面几项编排：

| 声明 | 效果 |
|---|---|
| `tab?: string` | 页内页签。同名组件归到同一页签，页签按首次出现排序；不带 `tab` 的组件显示在页签上方。只剩一个页签（含其余页签因权限被裁掉）时不显示页签栏。当前页签记在地址的 `section` 参数里，链接可以直接指向它。切换页签不清空表单。 |
| `dialog?: true` | 只用于 `form`。页面上只显示以标题为文字的按钮，点击后在弹窗里填写。相邻的弹窗表单排成一行。提交成功后关闭，声明了 `result` 的留在弹窗里显示结果。 |
| `aside?: true` | 宽屏时排到其他组件右侧的一栏，窄屏时排在它们后面。用于预检结果这类要和表单对照看的内容。 |
| `collapsed?: true` | 只用于 `text`。相邻的几段合成一张默认收起的卡片，标题取第一段。用于须知、风险提示这类长说明。 |
| `items[].group?: string` | 只用于 `choices`。同名选项归到同一组。 |
| `items[].icon?: string` | 只用于 `choices`。标题前的图标地址。一组里只要有一项带图标，其余各项显示默认图标。 |
| `reorder?: string` | 只用于 `table`。行前出现拖动手柄，放下时调用该操作，输入 `{ id, to }`：把行 `id` 移到行 `to` 现在的位置。调用方无权执行时不显示手柄；搜索过滤时和窄屏列表不能拖动。拖动只能用指针，需要同时提供「上移」「下移」这类行操作。 |
| `rowActions[].menu?: true` | 只用于 `table`。这个行操作总在「更多」里。 |

以下由宿主统一处理，插件不用声明：

- `metrics` 显示为一条紧凑的键值摘要；手机上没有 `detail` 的项按「标签—值」逐行排列。
- 表格里整列为空的列不显示；行操作超过 3 个时，其余收进「更多」；记录超过 20 条时分页并可以搜索。
- 带标题的分区达到 4 个的表单显示分区目录。表单高过窗口时提交按钮固定在底部。
- `choices` 超过 8 项时可以搜索。一组选项都没有说明时，带标签或图标的显示为一排小卡片，只有名字的显示为一行链接。

## 3. 将来 / 待定

1. **选项源**（C6）：选项的来源、过期、分组、`allowCustom`、存量值失效提示。本分册只做静态选项的成员检查。
2. **凭据引用**：`credential-ref` 种类只预留、未实现，规则见 C5 §3。

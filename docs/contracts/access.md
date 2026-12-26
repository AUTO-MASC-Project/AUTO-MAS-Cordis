# C9 权限等级

> 状态：已实现（Runtime 0.14、SDK 0.4）。
> 相关代码：`server/access-policy.ts`（等级常量，前后端共用）、`server/access.ts`（授权判断）、`server/ui.ts`（守卫与页面裁剪）、`server/fields.ts`（字段等级）、`server/schema.ts`（插件配置等级）。

## 1. 用途

管理员提供完整的 MASC 运行环境，用户用同一个 WebUI 查看和调整自己的账号。因此每个页面、操作和设置项都要回答两个问题：

- **等级**：这一类事，几级的人能做。由插件用 `level` 声明。
- **归属**：对哪个游戏账号做。由管理员逐账号授权，插件只需要说明操作涉及哪个账号。

两个条件相互独立，必须同时满足。等级声明不能绕过归属。

**不声明就只有 4 级及以上可见。** 忘写声明的后果是用户看不到，不会是泄露。

## 2. 契约

### 2.1 等级

| 等级 | 名称 | 适合放什么 |
|---|---|---|
| 1 | 游客 | 公开的只读信息，例如队列状态。游客不能执行任何动作 |
| 2 | 用户 | 自己账号的业务内容：登录凭证、关卡、任务、单独通知、运行记录、立即运行 |
| 3 | 管家 | 所有账号的日常运营：队列、共享计划、运行设备、环境档案 |
| 4 | 管理员（默认） | 插件、系统设置、宿主路径、命令、前后脚本 |
| 5 | 超级管理员 | 任命管理员、修改等级设置 |

给一项设置选等级时，按顺序问：

1. 改了它，宿主会运行别的程序，或读写别的路径吗？是 → 4。
2. 改了它，会影响其他账号或抢占设备吗？是 → 3。
3. 它只决定这个账号在游戏里做什么吗？是 → 2。

归属规则：3 级及以上可访问全部账号。2 级默认只能访问被授权的账号，每条授权可以单独设为「只读」和「允许立即运行」；等级设置里打开「全部账号」后，2 级也能访问全部账号。

### 2.2 声明

等级写成数字，或写成附带归属的对象：

```ts
type UiRule = AccessLevel | AccessRequirement

type AccessRequirement = {
  level?: AccessLevel          // 缺省 4
  scriptId?: string            // 操作涉及的托管和游戏账号
  accountId?: string
  permit?: 'edit' | 'run'      // 'edit' 排除只读授权，'run' 要求允许立即运行
  routeId?: string             // 管理员可以逐个登录账号开放或隐藏的路由
}

/** 函数按输入决定，返回 undefined 表示拒绝。 */
type UiGuard<T> = UiRule | ((input: T, actor?: AccessPrincipal) => UiRule | undefined)
```

| 位置 | 写法 |
|---|---|
| 页面 | `{ id, title, level: 2, components }` |
| 整个作用域 | `ui.scope(ctx, page, queries, actions, { level: 2 })`：页面和未单独声明的查询、动作都用这个等级 |
| 单个查询、动作 | 第五个参数的 `queries` / `actions`，按操作 ID 写 `UiGuard` |
| HTTP 路由、下载 | `ui.route`、`ui.download` 的最后一个参数 |
| 选项源 | `OptionSourceSpec.access`，缺省值见 §2.6 |
| 页面里的组件 | 组件的 `level` |
| 分组、字段 | 分组的 `level`；字段的 `level` 与 `readLevel` |
| 密文源 | `SecretSourceSpec.level`，只能是 4 或 5，缺省 4，见[凭据契约](credentials.md) §2.5 |
| 表单源 | `FormSourceSpec.access`（与查询相同，缺省 4），值需要分级时实现 `level` 钩子，见 [ui.md](ui.md) §2.6 |
| 插件配置 | `Schema.xxx().level(4)`，见 §2.5 |

```ts
ui.scope(ctx, { id: 'report', path: '/report', title: '周报', level: 2, components: [...] }, {
  'report.list': listReports,
  'report.detail': readReport,
}, {
  'report.note': saveNote,
  'report.rebuild': rebuild,
}, {
  level: 2,
  queries: {
    // 输入里没有 scriptId / accountId，由插件查出记录属于谁
    'report.detail': input => {
      const report = find(input.id)
      return report && { level: 2, scriptId: report.scriptId, accountId: report.accountId }
    },
  },
  actions: {
    'report.note': { level: 2, permit: 'edit' },
    'report.rebuild': 4,
  },
})
```

### 2.3 宿主统一执行的规则

1. **自动归属**：输入里有 `scriptId` 或 `accountId` 时，宿主自动追加归属校验，守卫忘写也不会越权。用其他标识（运行记录 ID、报告 ID）的操作，必须像上例那样由守卫返回归属。
2. **列表要自己过滤**：不带账号的列表查询，处理函数用 `actor` 过滤，例如 `mas.access.allows(actor, { level: 2, scriptId, accountId })`。
3. **自动隐藏**：组件的查询或动作不允许当前账号访问时，组件不下发。页面没剩下组件时，页面和导航一起消失。指向不可访问页面的链接也不下发。
4. **不下发即不泄露**：被裁掉的字段，定义和已存的值都不会发给浏览器。
5. **保存时再验一次**：保存与展示使用同一个判断。提交了越级字段时报错并指出字段；没提交的隐藏字段保留原值，没提交的可编辑字段视为清空（表单总是整张提交，已保存的密码除外）。
6. **密码不随页面下发**：任何等级打开页面都只看到「已保存」。4 级及以上在可信连接内可以逐项点「查看」，见[凭据契约](credentials.md) §2.5。
7. **同一份数据**：管理员和用户的表单读写同一条账号记录，没有副本，也不需要审批。用户保存后，管理员看到的就是新值，下次运行直接使用。两边的差别只有等级不允许查看的运行环境设置。
8. **旧页面不覆盖新内容**：账号表单带有打开时的版本（`fixed.$revision`，只计算调用者能改的设置）。期间有人改过时，保存返回 409，控制台载入最新内容并保留本人改动的项，核对后可再次保存。不带版本的调用不做这项检查。
9. **授权随时生效**：每次请求都重新判断，账号保存在写入事务内再核对一次。

插件不要自己比较 `actor.role` 或等级来决定显示什么，改为写声明。

### 2.4 字段

```ts
accountSections: [{ title: '理智作战', level: 2 }, { title: '运行环境', level: 3 }],
accountFields: [
  { key: 'fightStage', label: '关卡', kind: 'select', source: 'demo.stages', section: '理智作战' },
  { key: 'profile', label: '设备配置名', kind: 'text', section: '运行环境' },
  { key: 'quota', label: '本月次数', kind: 'number', level: 3, readLevel: 2 },   // 2 级只读，3 级可改
]
```

- 取值顺序：字段 `level` → 所在分组 `level` → 默认值。专项的托管与账号字段默认 4，页面表单的字段默认沿用表单动作的等级。
- `readLevel` 缺省等于 `level`，也就是改不了就看不到。它不能高于 `level`。
- `visibleWhen`、`sourceBy` 依赖了隐藏字段时，由宿主用已存的值计算，不需要插件处理。

宿主自带的账号设置：

| 内容 | 可修改 | 可查看 |
|---|---|---|
| 单独通知、自己的专属计划 | 2 | 2 |
| 名称、启用、剩余天数 | 3 | 2 |
| 内部备注、共享计划、运行设备 | 3 | 3 |
| 前后脚本 | 4 | 4 |

### 2.5 插件配置

```ts
import { Schema } from '@auto-mas/plugin-sdk/server/schema'

export const Config = Schema.object({
  interval: Schema.number().default(30).description('检测间隔').level(3),
  endpoint: Schema.string().description('服务地址').level(4, { read: 3 }),
  token: Schema.string().role('secret').description('访问令牌').level(5),
})
```

- 插件配置影响所有账号，`level` 只能取 3 到 5。用户的个人内容放账号字段，不放插件配置。
- 没有声明的配置项为 4。对象和交叉类型逐项判断；列表、字典、联合类型作为一个整体，按其中最严格的等级处理。
- `Schema` 从 SDK 导入，`.level()` 和它的类型由 SDK 0.4 起提供。不要直接导入 `schemastery`：插件目录里另装了一份时，那一份没有 `.level()`，插件会加载失败。

### 2.6 选项源

- 不写 `access` 时，取「使用这个选项源的专项字段」中最低的可见等级。字段对用户开放后，下拉框的选项随之可用，不必再写一遍。没有专项字段使用的选项源为 4。
- 专项选项源收到的输入中，调用者无权修改的字段由宿主换成已保存的值。插件不会收到用户伪造的宿主路径或设备名。
- 会读取其他账号数据、或能让宿主访问任意地址的选项源，自己写明 `access`。

### 2.7 硬底线

以下声明在注册时直接报错，插件无法放宽：

- `kind: 'hostpath'` 的字段：`level` 不低于 4，`readLevel` 不低于 3。
- 键名为 `command`、`args`、`cwd`、`env` 的专项字段：`level` 不低于 4。
- 插件配置：`level` 不低于 3。

### 2.8 登录账号的管理

- 4 级及以上可以管理登录账号，只能修改等级低于自己的账号，也只能授予低于自己的等级。
- 等级设置（名称、2 级是否可访问全部账号）只有 5 级可改。主账号固定为 5 级。
- 管理员可以在登录账号的权限页逐页隐藏或开放页面。插件给页面以外的动态路由登记 `ui.pageRoutes` 的 `routes` 后，也会出现在这个列表里。

## 3. 检查插件的分级

- 「插件配置 → 插件详情」列出该插件实际注册的页面、操作、字段和配置项等级，数据来自注册结果，不需要插件另写说明。未启用的插件没有注册，看不到清单。
- 安装或更新前，插件市场展示该版本在 `package.json` 的 `mas.levels` 里声明的等级清单，格式见[插件发布元数据](../plugin-market-plan.md#插件发布元数据)。清单由作者提供，用「插件详情 → 权限等级 → 复制为发布清单」导出。没有提供时市场如实说明，未声明等级的内容仍按 4 级处理。
- 「账号与权限 → 登录账号 → 以该账号预览」打开对方实际看到的界面。预览只能查看，动作一律拒绝。

发布前至少核对：

1. 用 2 级账号预览，页面里没有宿主路径、命令、设备和其他账号的信息。
2. 用 2 级账号直接请求未授权账号的查询和动作，返回无权访问。
3. 给用户开放的字段确实会影响运行结果。改了不生效的字段不要开放。

## 4. 将来 / 待定

1. **管理员调整某个页面的等级**：允许 5 级覆盖插件的声明，硬底线除外。
2. **校验发布清单里的等级**：安装前展示的 `mas.levels` 由作者声明（见 §3），安装后尚不与实际注册比对。
3. **事件推送按归属过滤**：事件通道目前只对管理员开放，其他等级由页面定时刷新。

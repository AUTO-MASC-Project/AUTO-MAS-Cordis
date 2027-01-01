# 插件开发

## 插件开发工作区

在 MASuzuran 源码根目录运行 `npm run plugin:new`，按提示输入插件名、中文简介和公开署名。默认使用 Git 的 `user.name`，可以用 `--author` 指定公开名称。发布前请检查 `package.json` 中的 `author.name`，也可添加 `author.url`。市场优先显示开发者，缺少署名时显示 npm 维护者。也可以传入名称和简介直接生成，再启动开发实例。

```sh
npm run plugin:new -- "@team/hello" --description "示例插件" --author "Alice"
npm run dev
```

脚本在 `external/` 下生成可直接运行的 TypeScript 插件与示例页面，入口分别为 `index.ts` 和 `client/index.ts`。插件仓根目录附带 SDK 提供的 `AGENTS.md`（插件开发约定）和发布工作流。默认初始化独立 Git 仓库，示例路径为 `external/plugin-team--hello`。可加 `--no-git` 跳过初始化。宿主 Git 忽略整个 `external/`，有额外依赖的插件在自己的目录里安装并维护锁文件。已有仓库可用 `git clone <仓库地址> external/hello` 加入工作区。

在开发版 WebUI 打开「插件管理 → 加载插件」，可看到已安装插件和 `external/` 下具有有效清单的插件。选择新插件并确认信任后，点击加载。后端和页面源码修改可热重载。登记和配置归属当前源码检出目录。切换到另一份检出目录或移动源码后，需要重新登记。

需要单独的宿主数据和一个集中管理多个插件的 Git 仓库时，可以创建独立工作区。

```sh
npm run workspace:new -- ../masc-plugins
cd ../masc-plugins
npm run dev
npm run plugin:new -- hello
```

独立工作区通过 `.mas-data/plugins/dev/` 管理插件，也从「加载插件」选择。宿主仓库移动后用 `MASC_HOST_DIR` 指向新位置。可以用 `npm run plugin:new -- hello --data-dir <数据目录>` 直接在指定数据目录下生成插件，并通过该实例加载。

发布插件时，在插件目录安装开发依赖并运行 `npm pack`。脚手架会将 TypeScript 源码编译为 `dist/` 中的 JavaScript 和类型声明。可在包清单中填写类别、发布状态、多语言简介、运行要求、所需服务和权限等级清单。参见 [插件发布元数据](plugin-market-plan.md#插件发布元数据)。

## 插件管理的文件

Runtime 的 `mas.files` 服务使用启动时选定的同一个数据目录。官方插件在工厂中使用 `runtime.files.forPlugin(id)`。普通 Cordis 插件声明 `inject: ['mas.files']` 后，可以使用 `ctx.get('mas.files').forPlugin('auto-mas-plugin-example')`。使用 TypeScript 时，`@auto-mas/plugin-sdk/server/files` 提供 `pluginFiles(ctx, id)`、`MasFiles` 和 `PluginFiles`。`@auto-mas/plugin-sdk/server/workflow` 提供工作流程序模型的类型和 `workflowNodes(ctx)`。

| 调用 | 文件位置和用途 |
| --- | --- |
| `await files.data('cache')` | 创建 `<数据目录>/plugin-data/<插件 ID>/cache/`。每个参数表示一层目录。插件升级仍使用同一目录。 |
| `await files.account(scriptId, accountId)` | 创建该插件的 `accounts/<标识>/`，标识由托管 ID 和账号 ID 共同派生。 |
| `await files.work()` | 在该插件的 `work/` 下创建唯一运行目录。调用方在任务结束或取消时用 `finally` 清理。 |

使用稳定的小写官方插件 ID 或 npm 包名申请命名空间。目录服务拒绝越界路径、Windows 设备名和下级目录联接。任务参数文件、托管程序副本、下载、缓存都跟随数据目录。宿主数据库、共享凭据和已有归档继续使用数据根下原有位置。读取用户指定的外部工具、按用户要求编辑其配置、导出到用户指定的位置时，应明确传入相应目标路径。

### 官方插件的写入位置

| 插件 | 数据处理 |
| --- | --- |
| MAA | 原生账号工作副本位于 `plugin-data/maa/accounts/`。首次访问旧账号时核对并复制，保留旧副本，有冲突时提示。CLI 与更新器共用选定核心对应的状态和缓存，临时任务使用独立工作目录。更新核心时写入用户选定的核心安装。 |
| OK-WW、MaaFramework、M9A、MSS、MaaFramework 项目管理 | 账号覆盖、探针、Python 与 worker 临时文件使用独立工作目录。OK-WW 的托管截图持久保存在插件目录。 |
| 桌面分身、虚拟显示器 | 辅助脚本和 PowerShell 编译临时文件使用插件工作目录。驱动操作使用宿主 Windows 接口。 |
| 通用脚本、游戏、模拟器 | 用户未指定工作目录时，使用对应插件的持久目录；不同通用托管账号分开保存。依靠相对参数读取外部资源的旧脚本，可以显式指定原工作目录。 |
| 数据管理、存储 | 旧历史导入的 SQLite 快照和预览副本位于数据根。SQLite 在内存中处理临时表。MySQL、PostgreSQL 和 MongoDB 驱动连接用户指定的数据库。 |
| BAAH、BetterGI、HSR、MaaEnd、OK-NTE、SRC、Whimbox、Zenless | 从选定的引擎目录或上游配置读取任务。用户在原生编辑、生成或恢复操作中选中的上游配置，继续写回该工具要求的位置。 |
| 市场、社区、通知、OBS、工作流、Node 模块 | 已有市场归档、凭据密钥、回放归档和共享模块沿用数据根中的既有路径。OBS 生成的原始录像遵循 OBS 的设置。用户明确下载或导出的文件写入其选择的位置。 |
| 其余控制台、设备、通知渠道、MCP 和核心服务 | 通过数据库、共享宿主服务、系统/设备接口保存业务状态，或仅使用内存。模拟器镜像与第三方程序自行管理的文件遵循各自的配置。 |

Windows、macOS 和 Linux 的独立 Desktop 宿主均以 Runtime 的数据根作为桌面配置基准，Electron 配置、缓存和日志位于 `desktop-profile/`。Windows 安装目录中的 `mas-data-directory.ini` 记录自选数据目录的位置。

## 依赖声明

必需依赖写 `inject`，可选依赖写 `want`，提供的服务写 `provide`。`want` 里给了函数的，服务出现时自动运行，消失时撤掉它登记的内容：

```ts
import { definePlugin } from '@auto-mas/plugin-sdk/server/features'

export default definePlugin({
  inject: ['mas.database'],
  want: {
    'mas.ui': ctx => registerPages(ctx),
    'mas.notifications': true, // 只做声明，用到时 ctx.get
  },
  apply(ctx) {},
})
```

完整规则见[依赖声明契约](contracts/dependencies.md)。

## 插件配置声明

插件配置页按组展示插件名和运行状态，详情显示组件提供的服务和依赖。官方插件可按短名称或完整 npm 包名搜索，例如 `adapter-maa` 和 `@auto-mas/auto-mas-plugin-adapter-maa`。Cordis 插件导出 Schemastery `Config` 或 `schema` 后，控制台会根据声明渲染配置并把提交交给后端校验。第三方插件可以先点「读取配置声明」，载入模块并填写必填配置，再启用插件。启用中的插件保存后由 Cordis 重新应用配置。插件也可用 `UiRegistry.schemaForm(ctx, action, schema, handler)` 把同一套声明用于功能页的表单。

插件载入或启动出错时，错误消息记进系统日志（来源 `plugins`），4 级及以上账号在插件详情里也能看到，下次成功启动后清掉。只取消息，不带调用栈；配置里的密钥和带账号的链接会打码。打码认不出所有写法，抛错时不要把凭据拼进消息。终端输出与系统日志内容相同。写日志的等级和方法见[日志契约](contracts/logging.md)。

```ts
import { Schema } from '@auto-mas/plugin-sdk/server/schema'

export const Config = Schema.intersect([
  Schema.object({
    endpoint: Schema.string().role('link').description('API 地址').required(),
    token: Schema.string().role('secret').description('访问令牌'),
    retry: Schema.boolean().default(false).description('是否重试'),
  }).description('连接设置'),
  Schema.union([
    Schema.object({
      retry: Schema.const(true).required(),
      attempts: Schema.natural().min(1).max(10).default(3).role('slider'),
    }),
    Schema.object({}),
  ]),
])
```

用 `.required()` 标记必填字段，用 `.default(value)` 指定留空时的默认值。两者同时声明时先填默认值，再校验。空白的必填文本仍视为缺失，`false` 与 `0` 都是有效的输入。保存配置和启动插件使用同一规则，配置无效时插件无法启动。密码已有值会保存在后端，浏览器留空会保留已有密码。

`Schema` 从 SDK 导入，这样 `.level()` 等宿主扩展始终可用。第三方插件如果自带独立的 Schemastery，要把空数组或空对象用作默认值，可以直接使用 `.default([])` 或 `.default({})`。Schemastery 会为集合隐式生成相同的默认值，宿主需要保留单独 `.required()` 的含义。

Schema 也支持说明、隐藏或禁用、折叠、正则和范围，以及对象、元组、字典、数组、单选和条件分支。转换函数由后端运行。相关接口见 [Schemastery](https://github.com/shigma/schemastery) 和 [Koishi 配置构型](https://koishi.chat/zh-CN/schema/)。

路径可用 `Schema.string().role('path', { filters: ['.json', 'directory'], allowCreate: true })` 声明。仓库内部也提供 `server/schema.ts` 中等价的 `Schema.path()`。浏览器选择器提供文件名或目录名，控制台用名称查找 `MAS_WORK_ROOTS` 下的候选路径。确认后表单使用后端校验过的绝对路径。浏览器也可直接浏览后端目录，整个选择流程只提交路径。

从侧边栏「系统 → 全局设置」或直接访问 `/settings`，可以管理外观与语言、服务与访问、通知，以及每个已启用插件的设置。插件声明了 `Config` 或登记了面板，就自动得到一个以插件名称为标题的标签页，不用另写页面（[界面契约 §2.7](contracts/ui.md#27-插件设置页)）。控制台语言存于当前浏览器或桌面客户端，服务与访问用于配置 Runtime 监听、HTTPS 反代地址和访问控制。

插件可通过 `mas.ui` 的 `panel(ctx, pluginId, components, queries?, actions?)` 登记自己的控件及操作，它们显示在「全局设置」里该插件的标签页。`pluginId` 使用插件列表中的 ID。设置插件提供可选的 `mas.settings` 服务，业务插件把它写成[可选依赖](#依赖声明)，在接线函数里调用 `section(scope, id, { title, description?, aliases?, pluginId?, order?, components })`。每个设置分组 ID 对应设置页顶部的一个标签，同组插件声明的控件会依次显示在该标签下方。进入 `/settings` 时直接展示第一个标签，可通过 `/settings?tab=<id>` 分享具体设置。旧链接 `/settings/<id>` 和已登记别名也能定位到对应标签。`order` 较小的分组排在前面。声明 `pluginId` 时，该插件的面板只显示在这个标签，不再另外生成标签页。停用设置插件后，配置和面板显示在「插件管理」的插件详情里。Webhook 通知采用此方式，通知发送由其业务插件负责。

## 插件业务页面

常规配置由后端 Schema 生成表单。带侧边栏入口的插件可通过 `mas.ui` 注册业务页面，用自己的组件展示任务、列表和日志。导航、鉴权、路由和数据事件由控制台提供。

声明式表格的布尔列可设为 `{ key: 'enabled', label: '启用', toggle: 'example.toggle' }`。查询应返回每行的 `id` 和布尔状态，开关会向操作发送 `{ id, value }`，其中 `value` 是要保存的目标状态。

```js
import { fileURLToPath } from 'node:url'

export default {
  inject: ['mas.ui'],
  apply(ctx) {
    const ui = ctx.get('mas.ui')
    ui.client(ctx, 'example-workbench', {
      root: fileURLToPath(new URL('./client/', import.meta.url)),
      entry: 'index.js',
    })
    ui.scope(ctx, {
      id: 'example-workbench',
      path: '/example',
      title: '示例工作台',
      view: 'example-workbench',
      components: [],
    }, { 'example.summary': () => ({ count: 4 }) })
  },
}
```

浏览器入口导出 `mount(element, context)`，可挂载 Vue 应用或其他浏览器组件。入口及依赖需要构建成可直接由浏览器加载的 ES 模块。可用相对路径导入代码分块，通过 `new URL('./style.css', import.meta.url)` 加载该注册目录内的样式。建议样式限于插件容器。控制台通过同源接口读取这些资源，插件停用时撤销注册。

```js
export async function mount(element, { query, signal }) {
  async function update() {
    const { count } = await query('example.summary')
    if (!signal.aborted) element.textContent = `任务数 ${count}`
  }
  await update()
  return { update, dispose: () => element.replaceChildren() }
}
```

画布、编辑器这类需要整页空间的页面，可在页面声明里加 `layout: 'full'`。控制台把左侧栏和顶栏以外的区域全部交给该页面，不再加边距和宽度上限，挂载容器随窗口高度伸缩，页面自己安排内容和滚动。旧版宿主会忽略这一项并按普通页面显示，页面应自带一个最小高度。

`context` 还提供 `page`、`refresh`、`act(id, input)`、`navigate(href)` 和 `changed()`。数据刷新会调用可选的 `update()`，离开时取消查询并调用 `dispose()`。启用 HMR 时，重新构建浏览器模块或修改其样式会重新挂载当前插件页面。插件的浏览器组件使用当前控制台会话的权限，随信任的插件一起安装。

## 插件的权限声明

页面、查询、动作、下载、HTTP 路由、字段和插件配置都用 `level` 声明最低等级，不声明时只有 4 级及以上可见。例如 `ui.route(ctx, path, handler, 2)`、页面的 `level: 2`、配置项的 `Schema.number().level(3)`。涉及游戏账号的操作还要通过归属校验：输入带 `scriptId` / `accountId` 时由宿主自动追加，用其他标识时由守卫返回归属。完整规则见[权限等级契约](contracts/access.md)。

插件可从 `@auto-mas/plugin-sdk/server/access` 导入 `AccessLevel`、`AccessRequirement` 和 `AccessPrincipal`，从 `@auto-mas/plugin-sdk/server/ui` 导入 `UiRule` 和 `UiGuard`。列表类查询用 `access.allows(actor, { level, scriptId, accountId })` 过滤。动态子路由可在 `ui.pageRoutes` 的第三个参数登记 ID、路径、标题，以及按地址返回所需权限的 `match` 函数。`page:` 前缀由系统保留。插件卸载时，Cordis 会撤销对应的注册。

启用 MCP 后，AI 助手能使用的操作按同一套权限自动得出，插件不用另外适配。给 2、3 级可用的操作，以及不可恢复或影响主机的操作，请在 `ui.scope` 的 `operations` 里写清名称、说明、参数和影响。影响为 `destructive` 或 `host` 的操作，用访问令牌调用时要先确认。见[能力清单契约](contracts/capabilities.md)。

系统日志默认只有管理员可见，可逐个登录账号开放。获得此页授权的用户可以读取后端程序日志，游客看不到日志内容。

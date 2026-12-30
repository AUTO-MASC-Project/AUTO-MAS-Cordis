# 插件接口与适配

## 使用现有扩展点

功能仓链接用于追溯拆仓前的实现。修改已有官方插件时，先在当前独立仓找对应源码。

| 需求 | 对照入口 |
| --- | --- |
| 接入新游戏或脚本 | 见 `adapter-development` skill。[适配器接口](../../../../server/adapters.ts)、[适配契约](../../../../docs/contracts/run-reporting.md) |
| 新通知、模拟器或主题 | 复用同类插件的服务注册，例如 Webhook、SMTP 通知、MuMu 多开和铃兰主题。多开模拟器注入 `mas.environment` 并调用 `environment.emulators.registerDriver(kind, driver)`，宿主只内置通用 ADB。[Webhook](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Notifications/tree/main/plugins/notifications)、[SMTP](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Notifications/tree/main/plugins/notification-smtp)、[MuMu](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Devices/tree/main/plugins/emulator-mumu)、[铃兰主题](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Console/tree/main/plugins/theme-suzuran) |
| 共享服务或持久化 | 声明 `inject` 和 `provide`，经 Cordis 作用域访问服务。持久化用 `mas.database`：`registerModel` 声明 schema 和引用删除策略，扩充 `MasTables` 声明记录类型，给别的模型加字段用 `extend`，同步读取用 `mirror`。[数据库文档](../../../../docs/database.md#数据库存储) |
| 配置和页面 | 导出 Schemastery `Config` 或 `schema` 生成配置表单并在后端校验。页面优先用 `mas.ui` 的声明式组件和查询、动作。任务队列和随脚本变化的设置用 `ui.formSource` 描述，由宿主绘制，不自带浏览器代码（[声明式界面契约](../../../../docs/contracts/ui.md) §2.6）。外仓页面通过插件客户端入口提供，第三方自定义页面用 `ui.client` 注册导出 `mount(element, context)` 的 ES 模块。[WebUI 接口](../../../../server/ui.ts)、[业务页面](../../../../docs/plugin-development.md#插件业务页面) |

- `ui.scope` 登记页面、查询与动作。业务状态推进放在可复用的服务里，各入口校验参数后调用。
- 客户端用 `query`、`act` 和取消信号，卸载时清理监听与视图。
- 权限用 `level` 声明：页面、查询、动作、下载、路由、组件、字段分组、字段和插件配置项。用户账号的业务内容（凭据、关卡、任务、通知）写 2，设备和环境档案写 3，路径、命令和前后脚本保持 4。带 `scriptId` / `accountId` 的输入由宿主自动校验归属，用别的标识时由守卫返回归属，列表查询在服务端按 `actor` 过滤。[权限等级契约](../../../../docs/contracts/access.md)
- 给 2、3 级可用的操作，以及不可恢复或影响主机的操作，在 `ui.scope` 的 `operations` 里写名称、说明、参数和 `effect`。MCP 和工作流据此展示，`destructive`、`host` 的操作由令牌调用时会先要求确认。[能力清单契约](../../../../docs/contracts/capabilities.md)
- 直接给 HTTP 客户端调用时用同一作用域的 `ui.route` 注册带版本号的路径。宿主先校验会话、方法和路由权限。需要登录账号的路由声明 `account: true`，客户端用访问令牌连接，`MAS_TOKEN` 会被拒绝。验证时用隔离实例。[路由注册](../../../../server/ui.ts)、[请求分派](../../../../server/app.ts)。MCP 插件（`external/plugin-mcp`）是现成示例。
- 插件持久目录、账号目录与临时目录通过 `mas.files` 取得，用完在 `finally` 清理。[插件管理的文件](../../../../docs/plugin-development.md#插件管理的文件)
- 访问互联网、启动会联网的子进程都用 `mas.network`：`network(ctx).fetch`、`websocket`、`env()`、`npm`。[网络访问契约](../../../../docs/contracts/network.md)

## 第三方插件开发与封包

1. 在宿主仓根用 `corepack yarn plugin:new <名称>` 创建插件，或用 `corepack yarn workspace:new <工作区路径>` 管理一组插件。
2. 运行开发实例，在「插件管理 → 加载插件」选择源码并确认信任。验证启用、功能、重新加载和停用。
3. 交付独立包时运行 `npm pack`，检查归档含可运行的 JavaScript、客户端资源、包元数据和非可选运行依赖。包名用 `auto-mas-plugin-<名称>` 或 `@scope/auto-mas-plugin-<名称>`，官方插件用 `@auto-mas/auto-mas-plugin-<名称>`。[开发工作区](../../../../docs/plugin-development.md#插件开发工作区)、[市场元数据](../../../../docs/plugin-market-plan.md#插件发布元数据)、市场实现在 `external/plugin-market`。

## Ping 参考示例

`auto-mas-plugin-ping` 演示 Cordis 配置、服务、生命周期、WebUI 和自定义 HTTP 路由：页面 `/plugin-ping`，查询 `ping.status`，动作 `ping.run`，HTTP 入口 `POST /api/plugins/ping/v1/run`。它也演示分级声明：3 级可查看状态和手动检测，HTTP 入口和检测目标保持 4 级。

本机优先读 `external/plugin-ping` 的源码与 README。其他检出可在插件市场按完整包名安装，或用 `npm pack auto-mas-plugin-ping@<版本>` 取归档。[npm 包](https://www.npmjs.com/package/auto-mas-plugin-ping)

## 借鉴上游实现

Koishi 的插件拆分、服务注入、生命周期、配置和控制台扩展方式可以参考，但要用当前 Cordis 和 MASuzuran 的类型与实际服务验证。[插件指南](https://koishi.chat/zh-CN/guide/plugin/)、[服务与依赖](https://koishi.chat/zh-CN/guide/plugin/service)、[生命周期](https://koishi.chat/zh-CN/guide/plugin/lifecycle)

- Cordis 4.0.0-rc.13 的组件组合入口是 `ctx.use()`。把 Koishi 代码需要的聊天会话、指令、Console 或数据服务映射到实际存在的 MASuzuran 扩展点。
- 复用代码前核对所在仓库的许可证，记录源文件、上游版本和本地改动，保留版权声明。无法确认时只借鉴设计，独立实现。[Koishi 许可证](https://github.com/koishijs/koishi/blob/master/LICENSE)、[主仓许可证](../../../../LICENSE)

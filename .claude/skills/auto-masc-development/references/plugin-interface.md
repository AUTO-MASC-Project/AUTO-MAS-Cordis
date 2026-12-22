# 插件接口与适配

## 使用现有扩展点

下表的功能仓链接用于追溯拆仓前的实现。修改已有官方插件时，先在当前独立仓查找对应源码，例如 SMTP 的 `external/plugin-notification-smtp/src/index.ts`。

| 需求 | 对照入口 |
| --- | --- |
| 接入新游戏或脚本 | 对照现有专项和 `AdapterSpec`，复用托管、账号、队列与执行阶段。按需订阅 `mas/run-stage`，需要顺序保证时用 `mas/before-script` 和 `mas/after-script`。用户自行安装的程序用 `AdapterSpec.installation` 声明并注册 `InstallationProvider`，路径、版本检查和 Mirror酱 / GitHub 更新交给宿主，不要自建路径字段或更新器。 [脚本程序契约](../../../../docs/contracts/installations.md) [专项说明](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters) [适配器接口](../../../../server/adapters.ts) [适配契约](../../../../docs/adapter-contract.md) |
| 新通知、模拟器或主题 | 复用同类插件的服务注册，例如 Webhook、SMTP 通知、MuMu 多开和铃兰主题。多开模拟器注入 `mas.environment` 并调用 `environment.emulators.registerDriver(kind, driver)`。 [Webhook](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Notifications/tree/main/plugins/notifications) [SMTP](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Notifications/tree/main/plugins/notification-smtp) [MuMu](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Devices/tree/main/plugins/emulator-mumu) [铃兰主题](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Console/tree/main/plugins/theme-suzuran) |
| 共享服务或持久化 | 在组件声明 `inject` 和 `provide`，通过 Cordis 作用域访问服务。可选服务可通过 `ctx.inject` 挂接。持久化统一用 `mas.database`：`registerModel` 声明 schema、版本迁移和引用删除策略，模块扩充 `MasTables` 声明记录类型，给其他模型加字段用 `extend` 存在 `extensions[插件 ID]` 下，同步读取用 `mirror`。 [设置插件](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Console/tree/main/plugins/settings) [数据库文档](../../../../docs/development.md#数据库存储) |
| 配置和页面 | 导出 Schemastery `Config` 或 `schema` 生成配置表单并在后端校验。页面优先用 `mas.ui` 的声明式组件和查询、动作。主仓页面保留宿主视图表。外仓页面和自定义字段通过插件客户端入口提供。第三方自定义页面用 `ui.client` 注册导出 `mount(element, context)` 的 ES 模块。 [WebUI 接口](../../../../server/ui.ts) [内置视图表](../../../../web/plugin-views.ts) [业务页面](../../../../docs/development.md#插件业务页面) |

- `apply(ctx, config)` 在组件自己的作用域运行。用作用域注册服务、事件、界面、路由与定时器，确保停用和热重载时释放监听、子进程等资源。保留已有插件配置和数据可读性。客户端使用 `query`、`act` 和取消信号，卸载时清理监听与视图。
- 用 `.required()` 声明启动所需的字段，用 `.default(value)` 声明省略时使用的值。两者同时声明时先填默认值，再校验。空白文本视为未填写，布尔值 `false` 和数字 `0` 保持原值。配置未通过校验时宿主不会调用 `apply`。
- `ui.scope` 登记页面、查询与动作。业务状态推进放在可复用的服务中，由各入口校验参数后调用。
- 权限用一个数字声明：页面、查询、动作、下载、路由、组件、字段分组和字段写 `level`，插件配置项写 `Schema.xxx().level(n)`，`Schema` 从 `@auto-mas/plugin-sdk/server/schema` 导入，不直接导入 `schemastery`。1 游客、2 用户（只限自己的账号）、3 管家、4 管理员、5 超级管理员。不写就只有 4 级及以上可见。用户账号的业务内容（凭证、关卡、任务、通知）写 2，设备和环境档案写 3，路径、命令和前后脚本保持 4。涉及托管账号的操作还需通过归属校验：输入带 `scriptId` / `accountId` 时宿主自动追加，用其他标识时由守卫返回归属，列表查询在服务端按 `actor` 过滤。用户和管理员编辑同一份数据：不要为用户另建表单、副本或审批状态，保存后直接用于运行。插件不要自己比较 `actor.role` 或等级来决定显示内容。[权限等级契约](../../../../docs/contracts/access.md)
- 需要直接供 HTTP 客户端调用时，用同一作用域的 `ui.route` 注册有版本的插件路径。当前 Runtime 先校验会话、HTTP 方法和路由权限，再把已解析请求体和访问主体交给处理器。沿用宿主鉴权与输入校验，通过 `MAS_TOKEN` 验证 Bearer 客户端时使用隔离实例。插件现有 MCP 入口也沿用同一注册方式。[路由注册](../../../../server/ui.ts) [请求分派](../../../../server/app.ts) [MCP 示例](../../../../server/mcp.ts)

## 第三方插件开发与封包

1. 在宿主仓根目录用 `corepack yarn plugin:new <名称>` 创建插件，或用 `corepack yarn workspace:new <工作区路径>` 管理一组插件。根仓脚手架默认在 `external/` 下创建独立 Git 仓库，宿主 Git 忽略此目录。独立工作区的插件源码位于 `.mas-data/plugins/dev/`。
2. 运行开发实例，在「插件配置 → 加载插件」选择源码并确认信任。验证启用、功能、重新加载和停用。在源码与产物间保留可识别的开发和发行入口。
3. 需要交付独立插件包时，在插件目录安装其开发依赖并运行 `npm pack`。检查归档包含可运行的 JavaScript、客户端资源、包元数据和随包发布的非可选运行依赖。包名支持 `auto-mas-plugin-<名称>` 或 `@scope/auto-mas-plugin-<名称>`。市场的本地上传当前仅支持发行版内置插件，第三方插件可先在隔离环境验证 npm 归档与源码加载。需要验证市场安装时使用能从 npm 注册表获取的确切版本。[开发工作区](../../../../docs/development.md#插件开发工作区) [市场元数据](../../../../docs/plugin-market-plan.md#插件发布元数据) [市场实现](../../../../server/market.ts)

## Ping 参考示例

`auto-mas-plugin-ping` 演示 Cordis 配置、服务、生命周期、WebUI 和自定义 HTTP 路由。页面是 `/plugin-ping`，查询为 `ping.status`，动作为 `ping.run`，HTTP 入口是 `POST /api/plugins/ping/v1/run`。示例还演示分级声明：3 级可查看状态和手动检测，HTTP 入口和检测目标保持 4 级。WebUI 和 HTTP 共用同一个探测服务。

本机优先读 `external/plugin-ping` 的源码与 README。其他检出可在 MASC 插件市场按完整包名安装已发布的版本，或用 `npm pack auto-mas-plugin-ping@<版本> --registry=https://registry.npmjs.org` 取得带源码、页面资源和使用说明的归档。[npm 包](https://www.npmjs.com/package/auto-mas-plugin-ping)

## 借鉴 Koishi 和上游实现

本机的 `D:/Dev/koishi` 是已安装依赖的 Koishi 模板工程。查核心行为时读 `node_modules/koishi/src` 和 `node_modules/@koishijs/core/src`。查控制台、插件配置或市场时，读相应 `node_modules/@koishijs/plugin-*/src`，必要时核对同包的 `lib` 或前端 `dist`。用相应包的 `package.json` 确认版本、上游路径及许可证。

需要观察界面或插件加载时，发现 Koishi 已在运行就直接访问现有控制台。本机参考地址是 `http://127.0.0.1:5140/`。需要启动时，从 `D:/Dev/koishi` 运行 `node ./node_modules/koishi/bin.js start`，并按启动日志打开实际地址。需要独立观察时，可向 `start` 传入单独的配置文件，使用回环地址、空闲端口和所需插件。

本机找不到目标插件或需要确认上游实现时，用 Koishi 官方资料和插件市场定位上游仓库、版本或提交、依赖及许可证。借鉴插件拆分、服务注入、生命周期、Schemastery 配置和控制台扩展方式时，使用当前 Cordis 与 AUTO-MASC 的类型和实际服务验证适配方案。[Koishi 插件指南](https://koishi.chat/zh-CN/guide/plugin/) [服务与依赖](https://koishi.chat/zh-CN/guide/plugin/service) [生命周期](https://koishi.chat/zh-CN/guide/plugin/lifecycle) [配置构型](https://koishi.chat/zh-CN/guide/plugin/schema) [插件市场](https://koishi.chat/zh-CN/market/)

- 逐项确认 `apply`、`inject`、服务提供、配置、日志和卸载行为。Cordis 4.0.0-rc.13 的组件组合入口是 `ctx.use()`。把 Koishi 代码所需的聊天会话、机器人指令、Console 或数据服务映射到实际存在的 MASC 扩展点。需要保留的功能通过小型适配层落地，并验证缺少可选服务、插件停用和热重载的行为。[Cordis 4.0.0-rc.13 发行说明](https://github.com/cordiverse/cordis/releases/tag/v4.0.0-rc.13)
- 复用代码前核对该代码及资源所在仓库的许可证。记录源文件、上游版本和本地改动，并保留许可证要求的版权与许可声明。许可证或兼容性无法确认时，仅借鉴设计并用本仓接口独立实现。[Koishi 仓库](https://github.com/koishijs/koishi) [Koishi 仓库许可证](https://github.com/koishijs/koishi/blob/master/LICENSE) [主仓许可证](../../../../LICENSE)

插件持久目录、账号目录与临时工作目录统一通过 Runtime 的 `mas.files` 服务取得。接口和命名规则见[插件管理的文件](../../../../docs/development.md#插件管理的文件)。

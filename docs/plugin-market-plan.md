# MASuzuran 插件市场规划

建议第一版在现有市场上增加官方插件目录，先服务精简安装后的按需选装和独立更新。用户在市场里按用途找到插件，查看兼容版本，确认后下载，重启后端生效，再从「插件管理」启用，在「全局设置」里配置。运行时继续通过 npm 更新，桌面安装引导和市场共用 npm 依赖声明。

## Koishi 的可借鉴做法

- **发布即登记。** Koishi 以 npm 作为包分发渠道，通过包名、语义化版本、宿主版本声明和 `package.json` 中的 `koishi` 字段识别插件。MASuzuran 使用 `mas` 声明市场元数据，使用 `autoMas` 声明官方包的运行时兼容信息。[Koishi 发布插件指南](https://koishi.chat/zh-CN/guide/develop/publish#koishi-%E5%AD%97%E6%AE%B5)
- **目录与下载源独立配置。** Koishi 可从独立目录读取插件信息，也可以扫描 npm。目录提供分类、官方认证和开发中等筛选。MASuzuran 的目录可由官方发布流程生成，用户可在桌面端首次安装或市场设置中选择 npm 下载源。[Koishi 市场实现](https://github.com/koishijs/webui/blob/master/plugins/market/src/node/market.ts) · [Koishi 搜索与分类](https://koishi.chat/zh-CN/manual/recipe/search)
- **安装、启用和更新各自有明确入口。** Koishi 允许用户选版本，安装后再配置和启用，更新可在依赖管理页批量确认。MASuzuran 可沿用自己的市场页和插件配置页，补上兼容版本选择、配置跳转和更新预览。[Koishi 安装和配置插件](https://koishi.chat/zh-CN/manual/usage/market)

## 插件发布元数据

在插件自身的 `package.json` 中填写 `mas`。该对象与其中各字段均可省略。插件市场根据公共 npm 搜索返回的包名和精确版本读取相应的版本清单。

```json
{
  "name": "auto-mas-plugin-stamina",
  "version": "0.1.0",
  "engines": { "node": ">=24" },
  "os": ["win32"],
  "cpu": ["x64"],
  "mas": {
    "hidden": false,
    "status": "developing",
    "category": "information",
    "description": {
      "zh": "查看游戏内体力状态",
      "en": "Show in-game stamina"
    },
    "locales": ["en", "zh"],
    "services": {
      "required": ["mas.ui"],
      "optional": ["mas.notifications"]
    },
    "levels": [
      { "kind": "page", "label": "体力", "detail": "/stamina", "level": 2 },
      { "kind": "operation", "label": "stamina.refresh", "level": 3 }
    ]
  }
}
```

- `hidden` 使用布尔值。`true` 会从市场浏览和搜索结果中移除该版本，并适用于未来的目录服务。已知完整包名和精确版本时仍可通过市场安装，已装插件可照常管理。
- `status` 接受任意字符串。预设值为 `stable`（正式版）、`beta`（测试版）、`testing-welcome`（欢迎测试）、`developing`（开发中）、`discouraged`（不推荐）。其余字符串显示为「其他」，缺省时省略状态。未来的官方目录可以使用可信的官方状态覆盖作者声明。
- `category` 接受任意字符串。预设值为 `adapter`（专项适配）、`theme`（主题）、`notification`（通知）、`game-management`（游戏管理）、`information`（信息拓展）、`core`（基础功能）、`utility`（实用工具）。其余字符串显示为「其他」，缺省时省略分类。
- `description` 使用由语言标签到一句话简介的字符串映射。中文市场依次采用 `zh-CN`、`zh`、`cn`、`en`、标准 `description` 和首个有效的其他语言简介。
- `locales` 使用语言标签字符串数组，供后续国际化功能读取。
- `services` 列出插件用到的 Cordis 服务。`required` 与代码里的 `inject` 一致，当前没有已启用的插件提供时，预检给出警告但不阻止安装。`optional` 只用于展示。
- `levels` 列出插件注册的页面、表单字段、配置项和接口的权限等级，市场在安装或更新前展示。每项的 `kind` 为 `page`、`field`、`config` 或 `operation`，`level` 取 1 到 5，等级由所选对象决定时省略。`detail` 和 `readLevel` 可选。启用插件后，在「插件详情 → 权限等级」选择「复制为发布清单」即可得到实际注册的内容。空数组表示不注册任何内容，省略时市场提示作者没有提供清单。

Node.js 版本、操作系统和处理器架构使用 npm 标准的 `engines.node`、`os` 和 `cpu`，不写进 `mas`。省略 `os` 或 `cpu` 表示不限制。预检时由 npm 拒绝不符合的插件。

与宿主共用的包写进 `peerDependencies`，自用的包写进 `dependencies`。使用 `autoMas.hostDependencies` 或自带打包的 `node_modules`（`bundleDependencies`）的包会在预检时被拒绝。

修改发布元数据后，递增插件版本并重新发布，市场才会读取新版本的描述。

## 当前基础

以下按 Desktop 2.1.1 和 Runtime 0.14.2 核对。桌面端在首次安装时引导用户建立私有 npm 项目。引导里可选的官方专项不写在 Runtime 清单里：按包名 `@auto-mas/auto-mas-plugin-adapter-*` 到所选 npm 源搜索，只列仍在发布、未隐藏且 `mas.category` 为 `adapter` 的包，名称取清单里的中文简介；搜索不到时照常安装，并提示装好后到插件市场安装。Runtime 通过项目的直接依赖识别选装插件，通过 Runtime 自身的依赖安装核心组件。第三方首次安装默认停用，原有启停状态和配置由数据库保存。

「插件管理」检查目标 Runtime 的启动协议，识别需要联动的插件。npm 解析用户指定的版本和 latest 标签，严格检查 peer 并生成候选锁文件。市场目录中的版本只用于展示。应用时按该锁文件安装，启动后检查组件和专项注册状态。回退以整套程序为单位，数据迁移需另行备份和恢复。[环境安装](../server/environment-install.ts) · [预检和切换](../server/runtime-releases.ts) · [启动器](../server/main.ts)

## 实施顺序

1. **官方目录和安装入口。** 在 npm 发布成功、核对已发布版本及摘要后，从同一份发布记录生成带版本号的静态 JSON 目录。目录收录 `@auto-mas/auto-mas-plugin-<名称>` 官方插件，通过稳定 ID 关联本地已装版本。详情至少显示名称、简介、类别、来源、支持平台、可安装版本和包大小。首批按专项托管、设备、通知、社区、桌面等用途筛选，并显示已安装、可更新、待重启和不可用原因。保留上次成功获取的目录和刷新时间，断网时仍能查看已安装插件及缓存目录。市场和首次安装引导共用注册表及版本约束。
2. **兼容选择与更新。** 元数据已支持 Node 版本、系统与架构、必需及可选 Cordis 服务，Runtime 与 SDK 的范围写在 `peerDependencies`，`autoMas` 只保留 `id` 和 `abi`。尚未实现的是在预检中推荐缺失服务的提供方。默认推荐当前环境可用的最高稳定版，预览版本由用户选择，安装计划始终记录精确版本和摘要。市场在确认前列出每项版本变化、缺失服务及可选提供方，复用现有配置 Schema。批量下载完成后统一提示重启，并按插件显示失败及回退原因。包版本切换保留原有配置和启停状态，涉及破坏性数据迁移的版本需要配置备份及恢复路径。
3. **开放社区插件。** [上架规范](https://github.com/AUTO-MASC-Project/AUTO-MASC-Plugin-Center/blob/main/docs/listing.md)和审核入口在插件中心仓库。目录维护者在 `reviews.json` 记录审核过的版本，市场在安装前标明所选版本是否经过审核。官方插件按包名作用域识别，作者声明用于描述功能和兼容性。搜索、详情和兼容预检只读静态信息；第三方如果需要执行模块来读取 Schema，和首次启用一样需要用户知情确认。摘要验证下载字节，npm provenance 提供来源和构建的可追溯证据。仍按现有 Cordis 配置和启停流程加载插件，并在确认界面说明后端进程权限。[npm provenance 说明](https://docs.npmjs.com/generating-provenance-statements/#provenance-limitations)

## 第一版验收

- 从干净的精简安装进入市场，能按类别找到官方插件并选择兼容版本。桌面引导与市场在同一注册表选中同一版本时得到相同的包和摘要。
- 公共 npm 与受支持镜像安装同一固定版本成功。下载失败、镜像摘要不符或宿主不兼容时，页面显示具体原因，现有版本仍可用。
- 插件更新完成后显示待重启。重启后核对生效版本、原配置和启停状态。模拟新版启动失败，确认回退到上一版本并能查到失败原因。
- 断网时能查看已安装插件和最近一次成功同步的目录。切回联网后可以刷新。

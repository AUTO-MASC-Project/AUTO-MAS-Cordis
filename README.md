<div align="center">

<img src="public/masc-avatar.jpg" width="128" alt="MASuzuran" />

# MASuzuran

**MAS = Management And Scheduling（管理与调度），suzuran 是铃兰。一切皆插件的自动化脚本调度平台**

[![License: AGPL-3.0](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)](LICENSE)
[![npm](https://img.shields.io/npm/v/@auto-mas/runtime?label=runtime)](https://www.npmjs.com/package/@auto-mas/runtime)
![Node.js](https://img.shields.io/badge/node-%3E%3D24-339933)
[![Powered by Cordis](https://img.shields.io/badge/powered%20by-Cordis-8a2be2)](https://github.com/cordiverse/cordis)

[下载桌面版](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Desktop/releases) · [快速开始](#快速开始) · [功能一览](#功能一览) · [用 AI 写插件](#用-ai-编写你自己的插件) · [开发文档](docs/README.md)

</div>
> [!WARNING]
> MASuzuran 仍然再积极开发中，可能会有破坏性变更和缺失的专项适配。

---

MASuzuran 是 [AUTO-MAS](https://github.com/AUTO-MAS-Project/AUTO-MAS) 基于 [Cordis](https://github.com/cordiverse/cordis) 的重写版本。它本身只是一个很小的宿主，**托管、调度、模拟器、通知、签到、主题，甚至 Web 控制台本身，都是插件**。

你可以只装需要的功能，也可以随时加入新功能。现有插件没有覆盖的游戏、脚本、通知渠道或页面，都可以写一个插件补上。项目对 AI 友好，不熟悉编程的用户也可以让 AI 帮忙编写。

## 核心特色

### 🧩 一切皆插件

- **建立在 Cordis 之上**：每项功能都是独立的 Cordis 插件，通过服务互相协作，可独立配置和管理启停状态。更新时由 npm 检查依赖关系。
- **按需组装**：运行时默认只带控制台、插件市场、调度和设备管理等核心插件，游戏专项、模拟器、通知渠道、社区签到和主题都从插件市场按需安装。
- **热重载**：修改插件代码或配置后立即生效，无需重启，已保存的配置和运行中的调度都会保留。
- **开放生态**：任何人都能把插件发布到 npm，命名为 `auto-mas-plugin-<名称>` 后即可在插件市场中被发现。

### 🤖 AI 友好

MASuzuran 的插件开发方式适合交给 AI 完成。你描述需求，AI 写代码，控制台即时加载：

- **一条命令生成脚手架**：`npm run plugin:new` 生成可直接运行的 TypeScript 插件和示例页面，AI 在此基础上修改即可，不用从零搭项目。
- **声明即界面**：插件只需用 [Schemastery](https://github.com/shigma/schemastery) 声明配置，控制台会自动生成表单并在后端校验。表格、指标、表单等业务页面也可以用声明式组件拼出，AI 不必写前端代码。
- **代码量小，结构统一**：每个插件都是一个 `apply(ctx)` 函数，通过 `ctx.inject` 使用宿主提供的服务。模式固定，方便 AI 参照现有插件写出新插件。
- **改完即见**：热重载让「让 AI 改 → 刷新看效果 → 再让 AI 改」的循环只需几秒。
- **AI 也能操作 MASuzuran**：启用 MCP 插件并签发访问令牌后，Claude、Codex 等 AI 助手可以通过 `/mcp` 操作控制台，能做的事与令牌所属账号登录网页后相同。

## 功能一览

下列功能已由官方插件提供，可在插件市场中按需安装。

- 🎮 **已支持多游戏托管**：在一个界面中管理十余款游戏的自动化脚本和多个账号，并复用上游脚本自己的配置。通用托管可以运行任意命令行程序，也可以运行任意 MaaFramework 项目。
- ⏰ **已支持队列与计划**：可以把多个托管组成队列并定时运行，也可以按账号、按日期安排不同任务。
- 📱 **已支持模拟器与游戏管理**：运行前自动启动雷电、ModAVD 等模拟器或 Windows 游戏，结束后清理本次启动的进程。
- 🔀 **已支持可视化工作流**：用积木编排托管、等待、条件和通知，多个线程并行，还能用积木编写并发布自定义节点。
- 🔔 **已支持七种以上通知渠道**：QQ 机器人、Server 酱、邮件、Satori、中国移动新消息、Windows 系统通知和 Webhook。
- 🏮 **已支持游戏社区**：米游社、森空岛、库街区、皎皎角、塔吉多每日自动签到，还可以查看体力和日常进度、活动日历及抽卡记录。
- 🧩 **已支持插件市场**：搜索并安装插件，预检 Runtime 和插件的批量更新，必要时切回上一套运行环境。
- 🖥️ **已支持 Windows 增强**：提供桌面分身（在子会话中后台运行桌面游戏）和 Parsec 虚拟显示器，并能为失败的任务保存 OBS 回放。
- 🎨 **已支持主题**：内置浅色和深色模式。安装主题插件，可以更换配色、图标和背景。
- 🌐 **已支持多端访问**：以 Web 为主，局域网或反向代理后可以在手机和平板上操作，也有 Windows 桌面客户端。
- 📦 **已支持旧版迁移**：可以一键导入原版 AUTO-MAS 的托管、账号、计划、队列和设备。

还缺什么？[写一个插件](#用-ai-编写你自己的插件)，或者去插件市场看看社区作者做了什么。

## 已支持的游戏与脚本

MASuzuran 负责调度，实际的游戏操作由各上游脚本完成。请先按上游说明安装并配置好对应脚本。下表列出已经有官方专项插件的游戏和脚本，新的游戏和脚本可以通过插件继续接入。

| 游戏 | 上游脚本 |
| --- | --- |
| 明日方舟 | [MAA](https://github.com/MaaAssistantArknights/MaaAssistantArknights)（maa-cli） |
| 明日方舟：终末地 | MaaEnd |
| 原神 | [BetterGI](https://www.bettergi.com/) |
| 崩坏：星穹铁道 | [三月七小助手](https://m7a.top/)、[StarRailCopilot](https://github.com/LmeSzinc/StarRailCopilot) |
| 绝区零 | 一条龙（OneDragon） |
| 鸣潮 | [OK-WW](https://github.com/ok-oldking/ok-wuthering-waves) |
| 异环 | OK-NTE |
| 蔚蓝档案 | [BAAH](https://github.com/BlueArchiveArisHelper/BAAH) |
| 重返未来：1999 | [M9A](https://github.com/MAA1999/M9A) |
| 星塔旅人 | [MaaStellaSora](https://github.com/MaaStellaSora/MaaStellaSora) |
| 无限暖暖 | [奇想盒](https://github.com/nikkigallery/Whimbox) |
| 任意游戏 | 通用托管（任意命令行程序）、任意 MaaFramework 项目、Node.js 工作流节点 |

各脚本的版本要求和运行条件见 [专项说明](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters/blob/main/docs/game-adapters.md)。想接入的脚本不在表中？可以参考已有专项插件，让 AI 帮你写一个新的专项插件。

## 快速开始

### 方式一：Windows 桌面版（推荐）

前往 [桌面版发布页](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Desktop/releases) 下载对应平台的桌面端。Desktop 2.1.0 首次启动时，从选定的 npm 源选择 Runtime 和需要的专项。桌面强化提供托盘图标和开机自启，默认勾选。已安装的环境直接从本机启动，升级桌面端不会自动更换 Runtime。

### 方式二：通过 npm 运行（Windows / Linux / macOS）

需要 [Node.js 24](https://nodejs.org/) 或更高版本及 npm。首次创建受管环境时只运行一次第一条命令，可在其后附加需要的插件全名。以后直接运行第二条命令。

```sh
npx --package=@auto-mas/runtime maszuran --init-environment
npx --package=@auto-mas/runtime maszuran
```

> 已发布的 0.15.0 命令名仍是 `maszuran`。下一版起改为 `masuzuran`，届时把上面两条命令里的 `maszuran` 换成 `masuzuran`，旧命令名不再保留。

启动后在浏览器打开 <http://127.0.0.1:5141>。跳过第一条命令也能运行基础控制台，此时由部署者自行管理 npm 依赖。

### 方式三：从源码运行

```sh
git clone https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis.git
cd AUTO-MAS-Cordis
corepack yarn install --immutable
corepack yarn prepare:plugins
corepack yarn build
npm start
```

未发布的开发分支需要先构建对应的独立插件仓库，再用 `corepack yarn prepare:plugins --from-workspaces` 代替上述插件准备命令。详见[本地构建说明](docs/build-and-release.md#构建发行版和-npm-包)。

## 首次使用

第一次打开控制台时，先注册超级管理员并设置密码。如果页面要求主机注册码，请打开后端数据目录中的 `admin-registration.key` 并填入文件内容。注册后即可进入控制台。需要游戏专项、模拟器支持或主题时，在「插件市场」中选择并安装。旧版 AUTO-MAS 用户可在「数据管理」中预览并导入配置。

1. 在「工作区」添加模拟器或游戏。
2. 在「托管管理」新建托管，选择游戏专项并填写上游脚本路径，再添加账号。
3. 在「调度中心」把托管加入队列并设置定时规则，或直接点击运行。
4. 在「运行历史」查看每次运行的阶段、日志和结果。

> [!TIP]
> 需要更多功能时，到侧栏「插件市场」安装。已安装插件的设置在「插件配置」中修改。

## 升级与恢复

在「插件市场 → 环境与依赖」选择 Runtime 或插件并预检。确认清单后，系统在独立目录安装依赖，等任务完成再切换。锁定版本与目标不兼容时，需先处理冲突。预检不会切换程序。

- 升级前先退出旧程序，备份实际数据目录和外部数据库。首次从旧版迁移时，桌面端根据 SQLite 记录推荐原有插件。外部数据库仅能自动识别驱动，请自行核对其余选项。
- 候选环境启动失败时，启动器尝试恢复上一次的程序。控制台可用时可在市场恢复，桌面端也可通过 `--repair-environment` 重新选择环境。**切换程序不会撤销数据库迁移。** 如旧版不能读取新数据，需配套恢复备份。
- 受管项目位于数据目录下的 `environment/releases/<ID>`。保留其中的 `package.json` 和 `package-lock.json`，以便核对当前环境。源码实例不通过市场改写开发仓库。

## 远程访问与安全

Runtime 默认从本机 `127.0.0.1:5141` 开始监听，遇到占用时依次尝试到 `5150`。在「全局设置 → 服务与访问」可修改地址、起始端口和尝试范围，重启 Runtime 后生效。

- 注册超级管理员后，控制台默认启用账号密码登录。管理员和普通用户可以从同一个 Runtime 地址登录。「插件配置 → 控制台认证」可修改超级管理员凭据，也可关闭默认开启的「Desktop 自动登录」。
- 通过 HTTPS 反代访问时，在全局设置填写 HTTPS 地址、固定起始端口并将后续尝试端口数设为 `0`。反代保留 `Host` 并转发 WebSocket（`/api/ui/v1/events`）。
- 监听非回环地址前，启用控制台认证或配置 `MAS_TOKEN`。

> [!WARNING]
> MASuzuran 能在运行它的电脑上启动程序、浏览目录和控制设备。请勿在未设置认证的情况下暴露到局域网或公网，也只安装你信任的插件。

常用环境变量：

| 变量 | 作用 |
| --- | --- |
| `MAS_HOST` / `MAS_PORT` | 监听地址和端口，默认 `127.0.0.1` / `5141` |
| `MAS_PORT_RANGE` | 起始端口占用后继续尝试的端口数 |
| `MAS_TOKEN` | Web 访问令牌 |
| `MAS_WEB_ORIGIN` | HTTPS 反向代理的访问地址，多个用逗号分隔 |
| `MAS_DATA_DIR` | 数据目录，默认 `~/.cordis-mas` |
| `MAS_WORK_ROOTS` | 允许在界面中浏览的目录列表，Windows 默认包含所有本地盘符 |
| `MAS_HEADLESS=1` | 只运行后台调度，不提供 Web 界面 |

## 常见问题

<details>
<summary><b>和原版 AUTO-MAS 是什么关系？可以同时使用吗？</b></summary>

MASuzuran 是基于 Cordis 插件框架的新版本，数据独立存放在 `~/.cordis-mas`，不会修改旧版的安装目录。可以在「数据管理」中导入旧版配置。导入后新托管和队列默认停用，请核对后再启用。密码、令牌和外部脚本文件需要另行处理。
</details>

<details>
<summary><b>关掉浏览器后任务还会运行吗？</b></summary>

会。调度由后端负责，浏览器只是控制界面。桌面版启用托盘后，关闭窗口会隐藏到托盘继续运行。
</details>

<details>
<summary><b>更新插件后程序启动不了怎么办？</b></summary>

候选环境启动失败时，启动器会尝试恢复原环境。如果仍无法进入控制台，请退出 Desktop，再用 `--repair-environment` 启动，选择上一套程序或重新安装。恢复程序不会撤销数据库迁移。
</details>

<details>
<summary><b>游戏社区的账号凭据安全吗？</b></summary>

凭据由后端加密保存在本机数据目录中，不会上传到任何第三方。通用备份不包含游戏社区的账号和记录。
</details>

<details>
<summary><b>可以在 Linux 服务器上运行吗？</b></summary>

可以通过 npm 方式运行 Web 版。不过很多上游脚本只支持 Windows，能否使用取决于对应脚本。
</details>

## 用 AI 编写你自己的插件

接入新脚本、增加一个通知渠道、做一个自己的数据面板，或者换一套主题，都可以交给 AI 写成插件。

**1. 准备开发环境**（需要 Node.js 24 和 Git）

```sh
git clone https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis.git
cd AUTO-MAS-Cordis
corepack yarn install --immutable
corepack yarn prepare:plugins
npm run plugin:new -- "my-plugin" --description "我的插件"
npm run dev
```

脚手架会在 `external/plugin-my-plugin/` 中生成插件源码，后端入口是 `index.ts`，页面入口是 `client/index.ts`。

**2. 让 AI 写代码**

在 Claude Code、Codex、Cursor 等 AI 编程工具中打开项目，用自然语言描述需求，例如：

> 参考 官方通知仓 `AUTO-MAS-Cordis-Notifications/plugins` 中的 Webhook 渠道，在 `external/plugin-my-plugin` 里实现一个通过 Bark 推送任务结果的通知渠道，配置项包括服务器地址和设备密钥。

**3. 加载并调试**

在开发版控制台打开「插件配置 → 加载插件」，选中你的插件并确认信任。之后 AI 每次修改代码，插件都会自动热重载。

**4. 分享**

在插件目录运行 `npm pack` 生成插件包，验证后可发布到 npm，供其他实例从插件市场安装。

> [!NOTE]
> 插件拥有和 MASuzuran 相同的系统权限。请检查 AI 生成的代码，只安装你信任的插件。

让 AI 开始修改前，可请它读取 [MASuzuran 协作约定](AGENTS.md)。配置声明、业务页面、主题、运行阶段钩子和发布元数据见 [开发文档](docs/README.md)。

## 参与开发

欢迎为本项目贡献代码，开发环境和测试方法见 [开发文档](docs/README.md)。欢迎通过 [Issues](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis/issues) 反馈问题或提出建议。

## 相关项目

- [AUTO-MAS](https://github.com/AUTO-MAS-Project/AUTO-MAS)：原版 AUTO-MAS
- [AUTO-MAS-Cordis-Desktop](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Desktop)：Windows 桌面客户端
- [Cordis](https://github.com/cordiverse/cordis)：本项目使用的插件框架
- 以及所有被调度的上游脚本项目，感谢它们的作者

## 许可证

本项目以 [AGPL-3.0](LICENSE) 协议开源。

MASuzuran 仅调度用户自行安装的第三方脚本。使用自动化工具可能违反部分游戏的用户协议，请自行评估风险。

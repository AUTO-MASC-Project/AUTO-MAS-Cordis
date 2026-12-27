# AUTO-MASC 开发文档

AUTO-MASC（Make All Script Cordis，简称 MASC）是独立于旧安装目录数据的 Web 优先自动化控制台。旧项目的功能对照基线是 `d115f788ec1d046664485608db1f1776b30b57c1`。

## 启动

需要 Node.js 24。以下命令在仓库根目录运行。如果当前分支的插件尚未发布，先按「构建发行版和 npm 包」中的联合构建说明准备全部外仓，第二行使用 `corepack yarn prepare:plugins --from-workspaces`。

```sh
corepack yarn install --immutable
corepack yarn prepare:plugins
corepack yarn build
npm start
```

浏览器入口为 `http://127.0.0.1:5141`。首次启动或修改正式版前端资源后执行 `npm run build`，日常基准测试直接运行 `npm start`。正式版默认使用 `~/.cordis-mas` 并输出 Cordis Loader 的组件应用、重载和卸载日志。关掉浏览器窗口后，后端继续调度。

开发时运行 `npm run dev`，打开终端给出的 Vite 地址（默认 `http://127.0.0.1:5173`）。这条命令同时启动 Vite 和启用 Cordis HMR 的后端，并把同源 API 和 WebSocket 代理到 Runtime 实际绑定的地址。Runtime 使用全局监听配置，启动时可用环境变量覆盖。只调试后端可运行 `npm run dev:server`。已有后端时，可运行 `npm run dev:web` 单独启动 Vite，并用 `CORDIS_MAS_WEB_BACKEND` 指定代理地址。

`npm start`、`npm run dev` 和 `npm run dev:server` 默认共用 `~/.cordis-mas`。同一数据目录由一个后端独占，切换启动方式时先退出旧后端。需要同时运行两套配置时，用 `MAS_DATA_DIR` 显式指定另一份数据目录。旧版开发数据可通过指定 `~/.cordis-mas-dev` 继续访问。

「插件配置」中的 `hmr` 在 `npm run dev` 和 `npm run dev:server` 下默认启用，在 `npm start` 下默认停用。手动启停只影响当前启动模式。HMR 的监听、重载和异常提示使用与 Loader 相同的 Cordis 控制台日志格式，WebUI 监听地址由 `webui` 日志输出。

保存 `server/` 下发行版插件或开发数据目录 `plugins/` 下的本地、市场插件及其模块依赖，Cordis 会重新应用受影响的组件并保留已保存的配置。监听支持 JavaScript、Node.js 可直接运行的 TypeScript 和 JSON。任务或插件配置变更进行中时，重载会延后。开发本地插件时，可在 `plugins/` 下直接维护源码并登记入口。宿主启动代码及原生扩展的变更需要重启。市场包更换登记入口时需要重新安装该包。 [Cordis HMR 机制](https://github.com/cordiverse/cordis/releases/tag/v4.0.0-rc.13)

桌面端在 AUTO-MAS-Cordis-Desktop 项目独立构建和发行。桌面壳通过 `@auto-mas/runtime/desktop` 启动已安装的 Runtime，并通过私有 IPC 提供托盘、通知和开机启动。浏览器服务也可单独运行。 [桌面项目](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Desktop)

## 构建发行版和 npm 包

```sh
corepack yarn build:packages
corepack yarn pack:plugins
```

Runtime 通过 npm 依赖安装 Web 控制台、插件市场、托管与调度、计划、历史、数据管理、通用脚本与设备管理。通用模拟器负责通过 ADB 连接设备和启动前台程序。MuMu、雷电、ModAVD 的多开支持由各自的插件注册，可从市场按需安装。旧版本升级后，装好并启用 `emulator-mumu` 即可继续使用已有 MuMu 托管。Windows 安装包和便携版由桌面项目生成。

主仓在 `packages/plugins/<ID>` 维护 19 个宿主插件及 `@auto-mas/plugin-sdk`。其余 40 个官方插件按插件 ID 独立维护。开发者可以将所需仓库检出到 `external/plugin-<ID>/`，直接用 IDE 打开该目录。每个目录都有自己的 Git 历史、依赖锁文件和构建命令。主仓忽略 `external/`。下表的功能仓链接用于追溯现有发行归档的源码。

| 归档来源 | 独立插件 ID |
| --- | --- |
| [Adapters](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters) | maa、baah、bettergi、zenless、okww、oknte、whimbox、m9a、mss、hsr、maaend、src、maafw、maafw-projects |
| [Devices](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Devices) | devices、emulator-mumu、emulator-ldplayer、emulator-modavd、desktop-session、virtual-display、obs-replay |
| [Notifications](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Notifications) | notifications（Webhook）、notification-windows、notification-smtp、notification-satori、notification-qqbot、notification-serverchan、notification-cmcc |
| [Console](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Console) | home、market、logger、settings、appearance、theme-suzuran |
| [Storage](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Storage) | storage-mysql、storage-postgres、storage-mongodb |
| [Workflows](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Workflows) | node-module |
| [Community](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-Community) | community |
| [MCP](https://github.com/AUTO-MAS-Project/AUTO-MAS-Cordis-MCP) | mcp |

普通构建只打包本仓 19 个插件、SDK 和 Runtime，共 21 个包。Runtime 的发行清单位于 `packages/runtime/package.json`，直接声明 npm 依赖和兼容范围。npm 在安装时解析依赖。本地构建产物和本次归档的摘要写入 `release/npm/` 与其中的 `index.json`。联调已有的外仓候选时，将 `MAS_PLUGIN_CANDIDATES` 指向包含全部 40 个归档与候选 `index.json` 的目录。

**从独立仓联合构建** 适用于新宿主接口还没有配套的公开版本时。将全部 40 个独立仓放在 `external/plugin-<ID>/`，逐仓安装依赖并构建，再从主仓执行下列命令。构建读取各仓现有的 `dist`，请在插件修改后先重新构建该插件。

```sh
corepack yarn build:packages --from-workspaces
corepack yarn pack:plugins
```

只准备源码调试缓存可用 `corepack yarn prepare:plugins --from-workspaces`。联合构建额外打包 40 个独立插件，共 61 个包。用户的实际依赖树由各自的 `package-lock.json` 记录。独立仓构建用的本地 SDK 开发版本可以和发行 peer 不同，候选验收须使用实际目标 SDK 和 Runtime。先在隔离的 npm 项目中用 `--strict-peer-deps` 安装候选，核对共享库、入口导入和服务状态。本地归档摘要只用于核对该次构建的产物。

在插件仓根目录运行 `corepack yarn install --immutable` 和 `corepack yarn build`。宿主按清单的开发入口加载后端源码，包含前端的插件需要重新构建浏览器资源。在宿主检出目录的 `.mas-data/official-plugin-workspaces.json` 中登记要联调的插件 ID 和仓根绝对路径，例如：

```json
{
  "notification-smtp": "D:/Dev/AUTO-MAS-Cordis/external/plugin-notification-smtp"
}
```

在宿主运行 `corepack yarn dev`，打开「插件配置 → 加载插件」，搜索「本地源码」或插件名。源码沿用原插件 ID、配置表单和服务。首次使用 SMTP 时，在插件详情保存服务器、加密方式和邮箱，再从加载对话框启用。修改映射后重启宿主。源码覆盖默认使用 `~/.cordis-mas-official-dev` 作为数据目录，可以用 `MAS_DATA_DIR` 指定其他目录。

`MAS_OFFICIAL_PLUGIN_WORKSPACES` 的 JSON 映射优先于本地文件，也支持旧功能仓根目录。普通第三方插件仍可直接放入 `external/`，经信任确认后加载。公开版本已兼容当前宿主时，`prepare:plugins` 可通过 npm pack 获取开发缓存所需的归档。

独立发布时先发布 SDK，再发布变更的插件。Runtime 发布前须在隔离项目中使用 npm 严格验证正式依赖可解析，并复核版本和归档摘要。Desktop 仅在桌面环境或启动协议发生变化时单独发版。

### npm 可信发布

所有包经 GitHub Actions 的可信发布（Trusted Publishing）上传，不需要 npm 令牌和 2FA 验证码，并自动附带来源证明。本仓的 `.github/workflows/publish.yml` 按标签发布：`sdk-v<SDK 版本>` 只发布 SDK；`plugins-v<Runtime 版本>`（同一版本重发时加 `-r<序号>`）只发布 npm 上已有发行记录的本仓插件；`v<Runtime 版本>` 构建本仓全部归档，依次发布 SDK、本仓插件和 Runtime，npm 上已有的版本会跳过，发布 Runtime 前用严格 peer 校验解析依赖。发版时先推 `sdk-v` 和 `plugins-v` 标签，用 `npm view` 确认新版本能查到（入库可能要几分钟）后再推 `v` 标签。已发布版本沿用 npm 上的原归档，因此不会误报摘要不一致。在 GitHub 的 Actions 页手动运行该工作流时，效果与 `v` 标签相同。外仓插件和脚手架生成的插件使用 `scripts/templates/publish.yml`，推送与 `package.json` 版本一致的 `v<版本>` 标签即可发布。

每个包需要在 npm 上登记一次可信发布者，即它所在的 GitHub 仓库和 `publish.yml`。仓库地址取自包清单的 `repository`，必须与执行发布的仓库一致，否则 npm 拒绝上传。登录 npm 官方源后运行：

```sh
npm login --registry https://registry.npmjs.org/ --auth-type=web
corepack yarn trust:npm
corepack yarn trust:npm external/plugin-maa external/plugin-home
```

不带参数时登记本仓的包，传入插件仓根目录时登记对应外仓插件。npm 登记可信发布者需要声明发布权限，脚本固定调用支持该参数的 npm 11.21.3，本机 npm 无需升级。每登记一个包都要通过一次 2FA，已登记过的包会报错，可只传入需要补登的插件。加 `--check` 时只列出各包在 npm 上的登记和期望的仓库，用于核对，同样需要 2FA。npm 只接受已存在的包，新插件需先在本机手动发布一次，再运行该命令。

发布到 npm 后，纯 Web 部署可运行 `npm exec --package=@auto-mas/runtime -- auto-masc`。本地测试可将 runtime 及它依赖的默认插件 tarball 一起安装到空 npm 项目，随后运行 `auto-masc`。已有脚本使用的 `auto-mas` 命令仍可启动程序。

在受管环境中，管理员进入「插件市场 → 环境与依赖」，选择安装、更新或卸载。预检会显示 Runtime、插件、级联变更与冲突，确认后在新目录安装。托盘的预检操作不会应用变更。数据库继续按插件 ID 保存配置和启停状态。

市场插件的 `search.endpoint` 默认从[官方插件中心目录](https://auto-mas-project.github.io/AUTO-MAS-Corids-Plugin-Center/index.json)读取名称、简介、关键词及版本历史。部署方可设置 `MASC_MARKET_DATA_CENTER_URL` 为数据中心文件的固定 `/download` 地址，市场插件优先访问该地址，获取失败时回退到 Pages。可用 `MASC_MARKET_PAGES_URL` 指定演练目录。两个环境变量均接受 HTTPS 或本机回环 HTTP 地址。目录按来源缓存一分钟，网络不可用时可使用数据目录中最近成功的快照。

在市场设置中填写自建 JSON 目录或 npm 搜索源，可将它设为唯一的搜索入口。旧格式目录只列出包名和版本时，市场会从配置的 npm 下载源补齐隐藏标记、简介和分类。旧目录缺少历史版本或按包名查找目录未收录的包时，也会从该 npm 源查询版本。目录失效且没有快照时，普通插件卡片会提示读取失败，仍可输入精确版本。使用「按包名安装」可从 npm 查询可用版本。市场的推荐更新使用 npm 源的 latest 标签。目录缓存只用于展示和发现，安装使用预检后生成的锁文件。

升级旧部署前先备份数据目录与外部数据库，重新核对旧插件清单及所需的数据库驱动。旧版缓存目录中的归档不会覆盖新环境的 npm 依赖。

## 管理员注册与旧数据导入

首次打开控制台时，先注册超级管理员。使用全新数据目录的本机回环浏览器，以及携带受信令牌的桌面客户端可以直接注册。在已有数据目录、远程监听或 HTTPS 反代上注册时，按照页面提示从后端数据目录读取 `admin-registration.key`。注册码在后端重启后更新，注册完成即失效。已经设置管理员凭据的实例沿用原账号。

在「数据管理」中导入旧 MAS 数据时，可先预览托管、账号、计划、队列、设备及可识别的历史。导入沿用已有记录，新增托管和队列需复核后手动启用。密码、令牌、原始日志和外部脚本文件需要单独处理。

## 插件开发工作区

在 AUTO-MAS 源码根目录运行 `npm run plugin:new`，按提示输入插件名、中文简介和公开署名。默认使用 Git 的 `user.name`，可以用 `--author` 指定公开名称。发布前请检查 `package.json` 中的 `author.name`，也可添加 `author.url`。市场优先显示开发者，缺少署名时显示 npm 维护者。也可以传入名称和简介直接生成，再启动开发实例。

```sh
npm run plugin:new -- "@team/hello" --description "示例插件" --author "Alice"
npm run dev
```

脚本在 `external/` 下生成可直接运行的 TypeScript 插件与示例页面，入口分别为 `index.ts` 和 `client/index.ts`。插件仓根目录附带 SDK 提供的 `AGENTS.md`（插件开发约定）和发布工作流。默认初始化独立 Git 仓库，示例路径为 `external/plugin-team--hello`。可加 `--no-git` 跳过初始化。宿主 Git 忽略整个 `external/`，有额外依赖的插件在自己的目录里安装并维护锁文件。已有仓库可用 `git clone <仓库地址> external/hello` 加入工作区。

在开发版 WebUI 打开「插件配置 → 加载插件」，可看到已安装插件和 `external/` 下具有有效清单的插件。选择新插件并确认信任后，点击加载。后端和页面源码修改可热重载。登记和配置归属当前源码检出目录。切换到另一份检出目录或移动源码后，需要重新登记。

需要单独的宿主数据和一个集中管理多个插件的 Git 仓库时，可以创建独立工作区。

```sh
npm run workspace:new -- ../masc-plugins
cd ../masc-plugins
npm run dev
npm run plugin:new -- hello
```

独立工作区通过 `.mas-data/plugins/dev/` 管理插件，也从「加载插件」选择。宿主仓库移动后用 `MASC_HOST_DIR` 指向新位置。可以用 `npm run plugin:new -- hello --data-dir <数据目录>` 直接在指定数据目录下生成插件，并通过该实例加载。

发布插件时，在插件目录安装开发依赖并运行 `npm pack`。脚手架会将 TypeScript 源码编译为 `dist/` 中的 JavaScript 和类型声明。可在包清单中填写类别、发布状态、多语言简介、运行要求、所需服务和权限等级清单。参见 [插件发布元数据](plugin-market-plan.md#插件发布元数据)。

| 环境变量 | 作用 |
| --- | --- |
| `MAS_HOST`、`MAS_PORT` | 覆盖全局设置中的监听地址和起始端口。`MAS_PORT=0` 由操作系统选端口 |
| `MAS_PORT_RANGE` | 覆盖起始端口占用后继续尝试的端口数。显式设置 `MAS_PORT` 时，省略此变量表示固定端口 |
| `MAS_IPV6_ONLY` | 监听地址为 `::` 时，`1` 仅接受 IPv6，`0` 在系统支持时同时接受 IPv4 和 IPv6 |
| `MAS_DATA_DIR` | SQLite 和本地插件目录，可以显式指定独立的测试配置 |
| `MAS_WORK_ROOTS` | 允许浏览的后端目录，用系统路径列表分隔符连接。未设置时包含用户目录、数据目录、工作目录、Program Files，Windows 上还包含所有本地盘符 |
| `MAS_TOKEN` | 设置 Runtime 直接访问地址的管理令牌，可作为 Bearer 凭据 |
| `MAS_WEB_ORIGIN` | HTTPS 反向代理的访问地址，例如 `https://mas.example.com`。多个地址用逗号分隔。需要启用控制台账号认证 |
| `MAS_HEADLESS=1` | 保留调度和健康检查，关闭 Web 控制台 |
| `MAS_DESKTOP_URL` | 桌面端连接已经运行的回环地址，桌面退出后独立后端继续运行 |

账号认证插件 `@auto-mas/auto-mas-plugin-auth` 在注册超级管理员后默认启用。超级管理员可在「插件配置 → 控制台认证」修改自己的用户名和密码。浏览器用户使用同一个 Runtime 入口登录。服务端保存加盐密码校验值。配置 `MAS_TOKEN` 且账号认证停用时，可在 Runtime 的直接访问地址用令牌登录。启用账号认证后，`MAS_TOKEN` 继续作为直接访问地址的 Bearer API 凭据。

### 插件管理的文件

Runtime 的 `mas.files` 服务使用启动时选定的同一个数据目录。官方插件在工厂中使用 `runtime.files.forPlugin(id)`。普通 Cordis 插件声明 `inject: ['mas.files']` 后，可以使用 `ctx.get('mas.files').forPlugin('auto-mas-plugin-example')`。使用 TypeScript 时，SDK 0.1.1 的 `@auto-mas/plugin-sdk/server/files` 提供 `pluginFiles(ctx, id)`、`MasFiles` 和 `PluginFiles`。SDK 0.1.3 的 `@auto-mas/plugin-sdk/server/workflow` 提供工作流程序模型的类型和 `workflowNodes(ctx)`。

| 调用 | 文件位置和用途 |
| --- | --- |
| `await files.data('cache')` | 创建 `<数据目录>/plugin-data/<插件 ID>/cache/`。每个参数表示一层目录。插件升级仍使用同一目录。 |
| `await files.account(scriptId, accountId)` | 创建该插件的 `accounts/<标识>/`，标识由托管 ID 和账号 ID 共同派生。 |
| `await files.work()` | 在该插件的 `work/` 下创建唯一运行目录。调用方在任务结束或取消时用 `finally` 清理。 |

使用稳定的小写官方插件 ID 或 npm 包名申请命名空间。目录服务拒绝越界路径、Windows 设备名和下级目录联接。任务参数文件、托管程序副本、下载、缓存都跟随数据目录。宿主数据库、共享凭据和已有归档继续使用数据根下原有位置。读取用户指定的外部工具、按用户要求编辑其配置、导出到用户指定的位置时，应明确传入相应目标路径。

#### 官方插件的写入位置

| 插件 | 数据处理 |
| --- | --- |
| MAA、MAA 更新 | 原生账号工作副本位于 `plugin-data/maa/accounts/`。首次访问旧账号时核对并复制，保留旧副本，有冲突时提示。CLI 与更新器共用选定核心对应的状态和缓存，临时任务使用独立工作目录。更新核心时写入用户选定的核心安装。 |
| OK-WW、MaaFramework、M9A、MSS、MaaFramework 项目管理 | 账号覆盖、探针、Python 与 worker 临时文件使用独立工作目录。OK-WW 的托管截图持久保存在插件目录。 |
| 桌面分身、虚拟显示器 | 辅助脚本和 PowerShell 编译临时文件使用插件工作目录。驱动操作使用宿主 Windows 接口。 |
| 通用脚本、游戏、模拟器 | 用户未指定工作目录时，使用对应插件的持久目录；不同通用托管账号分开保存。依靠相对参数读取外部资源的旧脚本，可以显式指定原工作目录。 |
| 数据管理、存储 | 旧历史导入的 SQLite 快照和预览副本位于数据根。SQLite 在内存中处理临时表。MySQL、PostgreSQL 和 MongoDB 驱动连接用户指定的数据库。 |
| BAAH、BetterGI、HSR、MaaEnd、OK-NTE、SRC、Whimbox、Zenless | 从选定的引擎目录或上游配置读取任务。用户在原生编辑、生成或恢复操作中选中的上游配置，继续写回该工具要求的位置。 |
| 市场、社区、通知、OBS、工作流、Node 模块 | 已有市场归档、凭据密钥、回放归档和共享模块沿用数据根中的既有路径。OBS 生成的原始录像遵循 OBS 的设置。用户明确下载或导出的文件写入其选择的位置。 |
| 其余控制台、设备、通知渠道、MCP 和核心服务 | 通过数据库、共享宿主服务、系统/设备接口保存业务状态，或仅使用内存。模拟器镜像与第三方程序自行管理的文件遵循各自的配置。 |

Windows、macOS 和 Linux 的独立 Desktop 宿主均以 Runtime 的数据根作为桌面配置基准，Electron 配置、缓存和日志位于 `desktop-profile/`。Windows 安装目录中的 `mas-data-directory.ini` 记录自选数据目录的位置。

### 浏览器访问与反向代理

Desktop、本机浏览器和 HTTPS 反代共用 Runtime 的监听。在「插件配置 → 控制台认证」可配置「Desktop 自动登录」，默认开启。启用控制台认证后关闭此项，Desktop 也会要求账号登录。管理员在「账号与权限」创建登录账号、编辑权限等级，并按游戏账号分配托管权限。

在「全局设置 → 服务与访问 → Runtime 监听配置」设置监听地址、起始端口、后续尝试端口数和 HTTPS 反代地址。保存后重启 Runtime 生效。同一页的「当前访问地址」列出本机、局域网和域名各自可用的地址，起始端口被占用而改用后续端口时会在说明中标出。默认从 `127.0.0.1:5141` 开始，端口占用时依次尝试到 `5150`，用尽后启动失败。同一数据目录仅允许一个 Runtime。

本机访问可绑定 `127.0.0.1`（IPv4）或 `::1`（IPv6）。`localhost` 使用系统优先解析到的回环地址。绑定 `0.0.0.0` 只监听所有 IPv4 网卡。绑定 `::` 监听所有 IPv6 网卡，在支持双栈套接字的系统上也接受 IPv4 连接。只需要 IPv6 时，开启「仅监听 IPv6」。浏览器应使用实际可达的地址，例如 `http://[::1]:5141`。IPv6 地址在 URL 中需要加方括号。

Runtime 只提供一个 HTTP 监听，HTTPS 证书由 Caddy、Nginx 等反向代理或隧道负责。有 HTTPS 反代时，先启用账号认证，再填写 HTTPS 地址、固定起始端口并将后续尝试端口数设为 `0`。HTTPS 地址每行一个，可同时填写多个域名。反代上游使用对应的 Runtime 地址和端口，保留请求的 `Host`，转发 `/api/ui/v1/events` 的 WebSocket 升级。HTTPS 地址使用账号密码认证。

反代与 Runtime 在同一台机器时，监听地址保持 `127.0.0.1` 即可。Caddy 自动申请和续期证书，默认保留 `Host`、转发 WebSocket 并写入 `X-Forwarded-For`：

```caddyfile
mas.example.com {
	reverse_proxy 127.0.0.1:5141
}
```

Nginx 需要显式写出这几项：

```nginx
location / {
	proxy_pass http://127.0.0.1:5141;
	proxy_set_header Host $host;
	proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
	proxy_http_version 1.1;
	proxy_set_header Upgrade $http_upgrade;
	proxy_set_header Connection "upgrade";
}
```

登录失败次数默认按连接来源限制。经本机反代访问时，Runtime 采信 `X-Forwarded-For` 的最后一项并按访客地址限制。反代在其他机器或未提供该请求头时，按登录账号限制。

从旧的独立浏览器监听升级时，Runtime 会读取已启用配置里的 HTTPS 地址。可在全局设置中沿用旧浏览器监听的地址和端口，继续使用原反代上游。清空 HTTPS 地址并保存可关闭继承的地址。账号和授权继续使用原有数据目录。

### 桌面托盘

「桌面强化」在 Desktop 启动自己的 Runtime 时注册三个托盘操作。打开数据文件夹和终端都使用 Runtime 实际的数据目录。终端启动 Desktop 随包的 Node.js 交互环境。

「预检运行环境更新」通过插件市场检查 Runtime 和未锁定的选装插件，托盘显示变更清单、冲突与警告。此操作只做预检，管理员可进入「插件市场 → 环境与依赖」选择并确认变更。

### 登录账号与权限等级

等级从低到高包含，高等级拥有低等级的全部能力。

| 等级 | 名称 | 能做什么 |
| --- | --- | --- |
| 1 | 游客 | 查看管理员选定的页面，队列页显示只读运行状态。 |
| 2 | 用户 | 查看已分配的游戏账号，修改登录凭证、业务配置、单独通知和专属计划，查询运行历史。立即运行需逐账号开启。 |
| 3 | 管家 | 运营全部托管账号，管理队列、共享计划和运行设备。 |
| 4 | 管理员 | 管理插件、系统设置、宿主路径、命令和前后脚本，以及 1 至 3 级登录账号。 |
| 5 | 超级管理员 | 任命管理员、修改等级设置和页面等级。主账号固定为 5 级。 |

5 级可在「账号与权限」中选择「编辑等级」修改等级名称，以及 2 级是否可访问全部账号。变更立即生效。

新建的登录账号默认为 2 级。在「管理权限」选定托管和其中一个游戏账号即可分配，可分别设置「只读」和「允许立即运行」。之后新增的游戏账号需单独分配。用「以该账号预览」可以查看对方实际看到的界面，预览中的操作一律拒绝。

默认要求登录。在「游客访问设置」关闭「要求登录」后，未登录的访客可以看到选定的只读页面，默认选中队列页。该页面列表也适用于已登录的 1 级账号。2、3 级账号默认看到等级允许的页面，可在单个登录账号的「管理权限」中隐藏或开放页面。5 级可在「账号与权限 → 页面等级」修改页面要求的等级，规则见 [访问契约](contracts/access.md#29-修改页面等级)。

运行历史沿用同一个历史列表和详情页。后台先按托管和游戏账号筛选，再搜索、排序和分页。缺少账号 ID 的旧记录可在「账号与权限 → 旧历史归属」按托管、账号核对，支持逐条确认或确认整组。只确认确属该账号的记录，尤其是曾经复用过账号备注的情况。

### 插件的权限声明

页面、查询、动作、下载、HTTP 路由、字段和插件配置都用 `level` 声明最低等级，不声明时只有 4 级及以上可见。例如 `ui.route(ctx, path, handler, 2)`、页面的 `level: 2`、配置项的 `Schema.number().level(3)`。涉及游戏账号的操作还要通过归属校验：输入带 `scriptId` / `accountId` 时由宿主自动追加，用其他标识时由守卫返回归属。完整规则见[权限等级契约](contracts/access.md)。

插件可从 `@auto-mas/plugin-sdk/server/access` 导入 `AccessLevel`、`AccessRequirement` 和 `AccessPrincipal`，从 `@auto-mas/plugin-sdk/server/ui` 导入 `UiRule` 和 `UiGuard`。列表类查询用 `access.allows(actor, { level, scriptId, accountId })` 过滤。动态子路由可在 `ui.pageRoutes` 的第三个参数登记 ID、路径、标题，以及按地址返回所需权限的 `match` 函数。`page:` 前缀由系统保留。插件卸载时，Cordis 会撤销对应的注册。

系统日志默认只有管理员可见，可逐个登录账号开放。获得此页授权的用户可以读取后端程序日志，游客看不到日志内容。

## 系统日志

`@auto-mas/auto-mas-plugin-logger` 随 Web 控制台默认启用。在侧栏「系统日志」查看 Loader、HMR、WebUI 和插件发出的 Cordis 日志。页面支持按级别和来源或消息关键词筛选，也可以暂停刷新或关闭自动滚动。后端在内存保留最近 1,000 条，重启后从新进程的启动日志开始记录。

插件可用 `ctx.logger('example').info('加载了 %d 个配置', count)` 写入系统日志。WebUI 沿用控制台认证，并遮盖常见凭据值。结构化参数和异常详情以占位文字呈现。专项脚本输出可在调度中心和运行历史查看。

## 插件配置声明

插件配置页按组展示插件名和运行状态，详情显示组件提供的服务和依赖。官方插件可按短名称或完整 npm 包名搜索，例如 `adapter-maa` 和 `@auto-mas/auto-mas-plugin-adapter-maa`。Cordis 插件导出 Schemastery `Config` 或 `schema` 后，控制台会根据声明渲染配置并把提交交给后端校验。第三方插件可以先点「读取配置声明」，载入模块并填写必填配置，再启用插件。启用中的插件保存后由 Cordis 重新应用配置。插件也可用 `UiRegistry.schemaForm(ctx, action, schema, handler)` 把同一套声明用于功能页的表单。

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

从侧边栏「系统 → 全局设置」或直接访问 `/settings`，可以管理外观与语言、服务与访问、通知。控制台语言存于当前浏览器或桌面客户端，服务与访问用于配置 Runtime 监听、HTTPS 反代地址和访问控制。

插件可通过 `mas.ui` 的 `panel(ctx, pluginId, components, queries?, actions?)` 在自身详情中登记控件及操作。`pluginId` 使用插件列表中的 ID。设置插件提供可选的 `mas.settings` 服务，业务插件可在 `ctx.inject(['mas.settings'], scope => …)` 内调用 `section(scope, id, { title, description?, aliases?, pluginId?, order?, components })`。每个设置分组 ID 对应设置页顶部的一个标签，同组插件声明的控件会依次显示在该标签下方。进入 `/settings` 时直接展示第一个标签，可通过 `/settings?tab=<id>` 分享具体设置。旧链接 `/settings/<id>` 和已登记别名也能定位到对应标签。`order` 较小的分组排在前面。声明 `pluginId` 时，设置插件会将该插件面板移至对应标签，停用设置后则恢复到插件详情。Webhook 通知采用此方式，通知发送由其业务插件负责。

### 插件业务页面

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

### 主题插件

在「插件配置 → theme」可以找到独立的 `theme-suzuran`（铃兰黄）。在「全局设置 → 外观与语言」选择主题和显示模式。预览只应用于当前标签页，保存后所有已连接的控制台都会更新。

主题插件依赖 WebUI 提供的 `mas.theme` 服务，可注册 JSON 清单或使用相同结构的对象。将清单和图片随插件发布。

```js
import { fileURLToPath } from 'node:url'

export default {
  inject: ['mas.theme'],
  apply(ctx) {
    const root = fileURLToPath(new URL('./theme/', import.meta.url))
    ctx.get('mas.theme').register(ctx, 'theme.json', { root })
  },
}
```

```json
{
  "schemaVersion": 1,
  "id": "example",
  "label": "示例",
  "palettes": {
    "light": { "primary": "#386650" },
    "dark": { "primary": "#a3d4ae" }
  },
  "surfaces": {
    "panel": { "blur": 14, "opacity": 0.86 },
    "card": { "blur": 9, "opacity": 0.82 },
    "inset": { "blur": 5, "opacity": 0.9 }
  },
  "assets": {
    "brand.avatar": "avatar.png",
    "brand.favicon": "favicon.png",
    "nav.home": "icons/home.png",
    "background.workspace": "images/pattern.webp"
  },
  "portraitBackground": "images/pattern-portrait.webp"
}
```

颜色使用 `#RRGGBB`，支持 `primary`、`background`、`surface`、`text`、`muted`、`border`、`sidebar`、`sidebar-text`、`sidebar-active`、`console`、`console-text`、`focus`、`success`、`warning` 和 `danger`。业务页可通过对应的 `--mas-*` 变量使用这些颜色。主题图片支持 PNG、JPEG、WebP 或 ICO，路径相对于已登记的主题目录。

`assets` 中的 `background.workspace` 设置默认工作区背景。主题清单可用顶层字段 `portraitBackground` 指定竖屏背景，窗口高度大于或等于宽度时自动切换。省略竖屏图片时沿用默认背景。

工作区背景和竖屏背景除 PNG、JPEG、WebP 外，也可以使用 MP4 或 WebM 视频。视频循环播放且默认静音，标签页不可见时暂停，系统开启「减少动态效果」时停在当前画面。动态 WebP 按普通图片处理。素材接口支持分段请求。

`wallpaper` 调整背景效果：`blur` 为 0–32 像素的模糊，`dim` 为 0–1 的页面底色遮罩强度，省略时使用默认强度，`volume` 为 0–1 的视频音量，省略时静音。浏览器不允许页面在用户交互前自动播放声音，设置了音量的视频会先静音播放，用户首次点击或按键后出声。静态图片且未设置模糊时，背景仍是 `.main-shell` 的 CSS 背景图，其余情况在工作区后方的独立图层中渲染。

`mas.theme` 的 `register()` 返回 `{ update(manifest) }`。用对象注册的主题可在运行时调用它替换清单，例如用户修改了自定义主题的设置，ID 需保持不变。

声明式表单新增两种字段：`kind: 'upload'` 将用户选择的文件分片提交给 `upload` 指定的动作，每次调用传入 `{ uploadId, name, size, offset, data }`，其中 `data` 为 Base64，动作返回 `{ uploadId }`，上传完成后该字段的值即为此 `uploadId`，可用 `accept` 和 `maxBytes` 限制类型和大小。`kind: 'color'` 提供取色器，值为 `#RRGGBB`。

`surfaces` 可分别配置主面板（`panel`）、普通卡片（`card`）和内嵌卡片（`inset`）。`blur` 为 0–32 像素，`opacity` 为 0–1 的底色不透明度。单独设置非零模糊时，底色不透明度默认为 0.85。缺省的层级沿用原有样式。业务插件可在卡片元素上加 `data-mas-surface`，值为相应层级。

主题可用 `nav.<页面键>` 覆盖指定的侧栏图标，用 `page.<页面键>` 单独设置页面标题图标。WebUI 优先查找页面声明的 `themeIcon`，其次使用页面注册的 `id`。例如，概览页的图标键为 `home`，可用 `nav.home` 覆盖，旧主题的 `nav.dashboard` 也能继续使用。缺省或图片加载失败时显示页面默认图标。铃兰黄使用页面默认侧栏图标。开发模式下修改 JSON 清单或图片会触发外观刷新，停用插件会回收对应资源。

## 运行引擎与调度节点

所有托管经同一个执行器进入「准备模拟器和游戏 → 启动脚本 → 完成脚本 → 结束任务」。在「运行历史 → 查看详情」可查看阶段、状态和时间。流程失败或取消时，未开始的阶段标记为跳过，结束阶段仍处理已取得的资源。

「运行环境」插件（`environment`，服务 `mas.environment`）提供一个页面「工作区 → 运行环境」（`/environment`），以「模拟器」「游戏」「脚本程序」三个标签管理目标，新建和编辑在 `/environment/<分区>/…` 子页进行。保存目标后在托管配置中关联。三类对象的行内都显示版本。模拟器管理等待 ADB 和 Android 启动完成，游戏管理支持 ADB 应用、Windows/Linux 前台程序和启动链接（仅 Windows）。准备阶段复用已运行的模拟器和安卓应用；桌面游戏已在运行时默认关闭后重新打开，托管可以改为继续使用。结束后默认只关闭本次启动且可确认归属的进程。规则见 [contracts/targets.md](contracts/targets.md)。已有专项可以沿用原生程序的设备和游戏配置，运行步骤会显示「上游托管」。

宿主只内置通用 ADB 模拟器。MuMu、雷电、ModAVD 等多开模拟器由驱动插件注入 `mas.environment`，调用 `environment.emulators.registerDriver(kind, driver)` 注册 `EmulatorDriver`。驱动声明管理程序字段、附加配置字段、自动发现规则、实例列表和准备流程，可选的 `maintenance` 声明实例操作和实例设置，由「管理实例」对话框通用渲染。按序号启停的驱动可直接复用 SDK `@auto-mas/plugin-sdk/server/environment` 导出的 `prepareManagedInstance()`。

`mas.scripts` 管理保存的托管、账号及运行快照。通过 `scripts.run` 提交 `overrides.config` 或 `overrides.params` 可覆盖本次参数，系统保留保存的配置。

「脚本程序」标签（`/environment?tab=installations`）也可以从 Mirror酱 / GitHub 全新安装程序，并按稳定版 / 公测版 / 内测版通道更新。用户在这里登记已安装的 MAA、maa-cli、BAAH、MaaFramework 项目、MaaEnd 等程序，托管配置的「脚本程序」分组引用其中一份。专项插件通过 `environment.installations.register(kind, provider)` 注册程序类型，其中的更新模块 `updater` 负责版本检查和更新；发布在 Mirror酱 或 GitHub 的程序用 SDK 的 `releaseUpdater()`，它处理下载校验、增量包失败改用完整包和回滚。宿主在运行前和手动更新时调用更新模块，不做定时检查。Mirror酱 由宿主插件 `mirrorchyan`（服务 `mas.mirrorchyan`）提供，全局 CDK 在其插件配置中填写，每份程序也可以单独填写。检查更新和验证 CDK 都不消耗 Mirror酱 的下载次数，只有实际下载计次。契约见 [contracts/installations.md](contracts/installations.md)。原先的 `maa-updates` 插件已删除，由 maa-cli 程序的「运行前更新」取代。

Cordis 插件可订阅 `mas/run-stage` 获取阶段状态。需要执行有顺序保证的扩展可使用 `mas/before-script` 和 `mas/after-script`，后置钩子运行时设备锁仍然有效。旧的 `mas/run-finished` 在结束阶段和结果落库后触发。专项适配上报动作和结果的约定见[专项适配契约](adapter-contract.md)。

在「新建托管」中选择「Node.js 工作流节点」，填写本机模块和 JSON 输入，可加入队列或工作流。手工添加的模块以 AUTO-MASC 后端账户的权限运行，应使用受信任的本机代码。

## 工作流验收样例

工作流是一段积木程序：每块开始积木带出一个线程，线程之间并行，由工作流插件直接解释执行。保存、触发、运行和两个积木工作区（工作流、自定义节点）都在这一个插件里，它默认启用，页面在 `/workflows` 下。插件向工具箱贡献节点和触发器的约定见[工作流节点契约](workflow-node-contract.md)。

在仓库根目录构建 WebUI 并运行 `npm start`。如需与现有实例并行验证，请为新实例指定独立的 `MAS_DATA_DIR` 和 `MAS_PORT`。调用自定义节点需要 Node.js 执行插件已安装并启用，联调本机检出时用 `MAS_OFFICIAL_PLUGIN_WORKSPACES` 指向它的仓库。

1. 打开「工作流 → 自定义节点」，输入节点名称，点击「插入示例」。示例会写一条日志并返回收到的输入。保存草稿，刷新后重新打开，点击「预览 Node.js」和「发布节点」。
2. 打开「工作流 → 新建工作流」，进入工作流工作区。在右侧「变量」里新建一个 JSON 变量「结果」。
3. 从「流程」把「重复」拖到「当手动启动」下面，再从「数据」把「写日志」放进循环里。从「开始」再拖出一块「当手动启动」，在它下面接「托管与节点 → 调用节点」，选择刚发布的 `v1`，「输出存入」选「结果」。工作区上方应显示 2 个线程，没有「不会执行」的提示。
4. 保存并运行。运行详情按线程列出步骤：线程 1 的日志有三行，线程 2 的「调用节点」步骤可查看输入、输出和日志，「变量」里能看到「结果」的终值。
5. 把线程 2 的开始积木换成「当收到 HTTP 请求」，名称填 `deploy`，保存并在列表里启用。用宿主令牌请求 `POST /api/workflows/v1/hooks/<工作流 ID>/deploy`，应返回 202 并起一次运行，请求体可用「触发载荷」读到。运行尚未结束时再次请求返回 409。停用后该地址不再响应。
6. 在线程里加入「等待」积木后运行，重启宿主，等待中的运行应在到点后继续。发布节点的新版本后，运行仍使用积木上选定的版本。恢复备份后，导入的工作流保持停用，核对后再启用。
7. 托管的结果：在「当手动启动」下面接「托管与节点 → 运行托管」，选一个托管，「结果存入」选「结果」。再接「流程 → 如果」，把「托管与节点 → 运行结果」放进条件，它会自动选中「结果」并读取「是否成功」。运行后「变量」里的「结果」带有 `success`、`status`、`logs`、`output`，专项适配上报过结果时还有 `summary`、`fields` 和 `sections`（如掉落）。把托管停用后再运行，这一步记为失败，`success` 为 `false`，线程照常走到后面的积木。
8. 通知：启用一个通知渠道插件（如 SMTP 邮件通知）并填好配置。把「通知 → 发送通知」放进「如果」里，「渠道」下拉选这个渠道，积木上会多出它的目标字段（SMTP 是「收件邮箱」），留空则发给渠道自己配置的收件人。积木上的「级别」可选信息、成功、警告、错误；在「插件 → 工作流」的配置里把「通知」改成「仅错误」后，级别低于错误的积木不再发出，这一步照常完成，「是否送达」为否，日志里写明原因。停用该渠道插件后重新打开编辑器，下拉里不再有它，保存会提示这个渠道现在不可用。
9. 宿主数据：从「宿主数据」拖出「读取记录」，集合选「账号」，填一个账号 ID，输出存入变量后运行，记录里的密码类字段显示为 `••••••`。「读取配置项」选一个插件并填配置项路径，可读到它当前的值。「查询运行历史」「列出托管」等积木来自各插件开放的操作，停用对应插件后它们从工具箱消失。
10. JSON：用「JSON」分组的「在列表中找第一项」「每一项的键」「深度查找键」处理上一步的结果。键不存在时得到空值，线程不会因此失败。

「运行设置」里的「资源被占用时最多等」留空表示一直等到脚本、目录或设备空闲，「等待过期时」决定停机期间错过唤醒时刻的等待怎么处理。「等待」积木的单位可选分钟、秒和小时，「等待事件」的时限填 0 表示不限时。

使用 `node --test server/workflow-engine.test.ts server/workflow-blockly.test.ts` 可重复验证多线程、变量类型、等待与重启、逾期策略、设备占用等待、托管结果、JSON 操作、触发器、节点贡献和备份恢复。运行 `npm run test:browser -- e2e/workflow.spec.ts e2e/blockly.spec.ts` 可验证工作流工作区和自定义节点发布。两组测试都需要 `MAS_OFFICIAL_PLUGIN_WORKSPACES` 指向 Node.js 执行和 SMTP 邮件通知插件的检出。这些用例是并入前写的，路径和操作名还没跟上，更新前不能作为通过依据。

```js
// example.mjs
export default async function run({ input, signal, log }) {
  signal.throwIfAborted()
  log('开始执行节点')
  return { result: Number(input.value) + 1 }
}
```

## 插件与迁移

- Cordis Loader 负责发行版组件的启动和停用。业务插件在服务作用域登记查询、动作及页面，Web 渲染器按声明呈现。自定义模块可放在数据目录的 `plugins/` 中，在插件中心登记后手动启用。
- 托管管理先选择专项，再进入独立配置页。托管详情里管理账号。调度中心的「新建任务」选择本次托管或队列、运行起点和账号范围。新建队列在独立页面保存定时规则。
- 游戏专项按上游入口独立注册。适用版本和运行条件见 [专项说明](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Adapters/blob/main/docs/game-adapters.md)。线上市场发现 npm 包名为 `auto-mas-plugin-<名称>` 的插件，也支持 `@scope/auto-mas-plugin-<名称>`。发布时可加 `auto-mas-plugin` 关键词。安装使用固定版本和 SHA-512 校验。插件包应交付可直接导入的 JavaScript 和所需依赖，并在包清单声明入口。新安装的插件由用户单独启用。
- 支持通用进程和 MaaFramework ProjectInterface V2 项目。MaaFramework 通过官方 `@maaxyz/maa-node` 在独立子进程运行。主机设备插件详情可检查 ADB，Windows 可使用 Win32 控制器。
- 「游戏社区」按角色提供手动签到与北京时间每日签到。插件配置中可开启「启动时签到」。早期未分组的账号会归入同名用户，凭据卡片可拖拽排序。
- 在「游戏社区 → 添加用户」保存后，按渠道添加社区凭据。每份凭据可关联该渠道下多个已绑定的游戏角色。添加角色时再选游戏并填写角色 UID 和区服，各角色有自己的签到计划。凭据表单可在独立标签页打开官网，已授权的凭据由用户回到控制台导入。
- 库街区与皎皎角支持短信登录。完成人机验证后输入短信码，凭据由后端加密保存。皎皎角可用「一键同步角色」添加社区签到与《二重螺旋》游戏签到。塔吉多支持账号密码登录，后端加密保存登录凭据。相关协议参考 [Better-MAS-Tools](https://github.com/Lance0174/Better-MAS-Tools/tree/d6de12de9f7ddf9762c10422eef7d21288330b8b/app/tools)。
- 森空岛的「一键同步角色」优先采用绑定信息中的渠道字段识别明日方舟官服和 B 服，缺少渠道字段时按 UID 判断。重新同步可以修正已有标签并保留该角色的签到计划。
- 既有游戏角色的凭据会迁移到所属渠道，角色标识、计划和历史随原记录保留。可以在编辑角色时改用同渠道凭据，重复保存的旧凭据可在解绑角色后删除。
- 「游戏信息」可查看原神、星穹铁道、绝区零、明日方舟、终末地和鸣潮的体力与日常进度，也可查看云原神剩余免费时长。查询失败会保留上次成功数据及其更新时间。通用备份不包含游戏社区账号与记录。
- 米游社凭据卡片提供「米游币任务」，遇到人机验证后可在弹窗中继续。游戏社区还提供活动日历、终末地资料库和抽卡档案。终末地的小黑盒补录会标记四星占位与五星补名，支持按角色撤销。
- 旧数据可在「插件配置」的「数据管理」中预览和导入。导入保留可识别的托管、账号、队列、计划、模拟器和游戏配置 ID 及关联，脚本路径可在对应托管详情查看。待核对的记录初始停用，旧运行历史可选导入。
- 插件启用时可通过 `/mcp` 查询已配置的托管、队列、运行历史和日志，并启动或停止已有任务。配置 `MAS_TOKEN` 的实例使用 Bearer 令牌。
- 基线功能的逐项实现及验证范围见 [功能对照](parity.md)。

## 数据库存储

默认使用数据目录下的 `mas.db`。MySQL、PostgreSQL 和 MongoDB 由可选的 `storage-mysql`、`storage-postgres` 和 `storage-mongodb` 驱动插件提供。驱动包自带客户端依赖。MongoDB 需要支持事务的副本集或分片集群。

切换时，在 `MAS_DATA_DIR/storage.yml` 选择目标连接，然后重启 Runtime。例如：

```yaml
target: server-pg
profiles:
  server-pg:
    backend: postgres
    options:
      host: 127.0.0.1
      port: 5432
      database: cordis
      user: cordis
      passwordEnv: CORDIS_PG_PASSWORD
      namespace: instance-a
```

MySQL 使用相同的连接字段，默认端口为 3306。MySQL 和 PostgreSQL 支持 `ssl: true`，也可使用 `userEnv` 引用用户名。MongoDB 使用 `backend: mongodb`，连接参数为 `uriEnv`、`database` 和可选的 `namespace`。每个后端进程需要能读取配置引用的环境变量。切回本地时使用 `target: sqlite`。

- 迁移进行中、失败或等待覆盖确认时，「全局设置 → 服务与访问 → 数据库与迁移」显示当前后端、目标和迁移结果。数据库正常连接时不显示。
- 目标命名空间已有 MAS 数据时，把该页面显示的覆盖确认值填入顶层 `confirmOverwrite` 后重启。MAS 会在目标内建立新的数据版本。源数据与目标旧版本会保留，重复切换应重新核对确认值。
- 恢复旧数据时，把 `target` 设为保留版本所在的配置，在顶层设置 `restoreGeneration: <版本 ID>` 后重启。使用「数据库与迁移」或启动日志提供的确认值再重启一次。恢复会把指定旧版本复制到一个新版本，当前数据仍保留。完成后可删除 `restoreGeneration` 和 `confirmOverwrite`。历次切换保留的版本信息在 `storage-snapshots/`。
- 迁移按集合校验记录数量和 SHA-256 摘要，再提交本地的 `storage-state.json`。目标连接或校验失败时，Runtime 继续使用上次成功的数据库。已生效的数据库无法连接时，Runtime 会报告启动失败。切回 SQLite 时，新数据版本存放于同一数据目录。
- 数据目录中的加密密钥和数据库状态文件应和数据库一起备份。保持源、目标配置引用的环境变量可用，直到迁移完成。

插件注入 `mas.database`，用同一组异步方法访问任何后端。模型描述记录的形状和关系，数据库负责增删改查、校验和引用完整性，插件不需要知道底层是哪种数据库。集合名用插件标识作前缀，记录含字符串 `id`，其余字段是可序列化的 JSON 值。

```ts
import type { MasDatabase } from '@auto-mas/plugin-sdk/server/database'
import { Schema } from '@auto-mas/plugin-sdk/server/schema'

const Reminder = Schema.object({
  id: Schema.string().required(),
  queueId: Schema.string().required(),
  at: Schema.string().required(),
  pending: Schema.boolean().default(true),
})

// 声明集合的记录类型，之后 get/list/put 都按它检查集合名、字段名和值的类型。
declare module '@auto-mas/plugin-sdk/server/database' {
  interface MasTables { 'example.reminders': Schemastery.TypeT<typeof Reminder> }
}

export default {
  inject: ['mas.database'],
  async apply(ctx) {
    const db = ctx.get('mas.database') as MasDatabase
    const unregister = await db.registerModel('example.reminders', {
      label: '提醒',
      schema: Reminder,
      version: 2,
      migrations: { 2: async tx => { await tx.update('example.reminders', {}, { pending: true }) } },
      references: [{ path: 'queueId', target: 'queues', onDelete: 'cascade' }],
    })
    ctx.effect(() => unregister)

    const due = await db.list('example.reminders', { where: { pending: true }, orderBy: { at: 'asc' }, limit: 20 })
  },
}
```

- **读写**：服务提供 `get`、`list`、`put`、`update`、`remove` 和 `transaction`。查询支持顶层字段的条件（等值、`in`、`contains`、`gt`/`gte`/`lt`/`lte`）、排序、字段投影、偏移和条数限制，`fields` 投影后返回类型只含所选字段。SQLite 后端把条件交给数据库执行，其他后端在宿主过滤，结果相同。
- **事务**：事务内用传入的 `tx` 读写。提交时检查读过的数据，遇到并发修改会整笔失败，可重新执行。外部调用等副作用放在提交之后。
- **模型**：`registerModel` 的 `schema`（schemastery）在每次写入时校验并补全默认值，未声明的字段原样保留。`version` 从 1 开始，提升版本时 `migrations[n]` 在注册事务里把数据从 n - 1 升到 n。不允许回退到更低版本。`label` 用于错误提示里的业务名称。注册返回的函数只撤销内存中的校验，持久化的引用规则继续有效。
- **类型**：通过模块扩充 `MasTables` 声明集合的记录类型，`MasExtensions` 声明扩展值的类型。推荐用 `Schemastery.TypeT<typeof schema>` 从 schema 推导，类型和运行时校验只写一份。
- **扩展其他模型**：`db.extend('queues', 'example', schema)` 让插件把自己的值存在记录的 `extensions.example` 下，写入时用该 schema 校验。插件未加载时，它的扩展值原样保留，不同插件之间不会冲突。
- **共享结构**：公共字段用 `Schema.intersect([Base, Own])` 组合；同一集合的多种子类型用带区分字段（如 `kind`）的 `Schema.union`，TypeScript 按区分字段收窄类型。
- **同步读取**：`await db.mirror(collection)` 返回内存中的只读镜像，`get`、`list`、`has` 都是同步的，写入的 Promise 完成前镜像已经更新。只用于配置类的小集合，插件停止时调用 `dispose()`。`db.subscribe(listener)` 接收每次提交的全部变更，包括引用规则连带修改的记录。

### 引用与删除策略

保存其他集合记录 ID 的模型在 `references` 中声明引用。声明随模型持久化，插件停用和服务重启后仍然有效。

| 路径写法 | 含义 |
| --- | --- |
| `planId` | 单个 ID |
| `scriptIds[]` | ID 数组 |
| `items[].scriptId` | 对象数组中的字段 |
| `program.**.scriptId` | `program` 下任意深度名为 `scriptId` 的字符串，用于工作流这类嵌套文档 |

`fallbackPath` 在主字段缺失或为 `null` 时使用，便于读取旧形状的记录。`onDelete` 决定目标被删除时怎么处理：

- `restrict`（默认）：仍被引用时拒绝删除，抛出 `MAS_STORAGE_REFERENCE` 错误，消息形如「计划「日常」仍被托管「官服」引用」，`conflicts` 列出来源集合、记录 ID、字段位置和目标 ID。
- `cascade`：同时删除引用它的记录，并继续处理被连带删除的记录。
- `detach`：只解除引用。标量字段被删除，`clear` 中的字段一并删除；数组去掉对应的项。嵌套路径不能使用。

写入时引用的 ID 必须存在，同一事务中可以先解除引用再删除目标。规则在数据库进程中于提交时执行，反向索引让删除不必扫描整个来源集合。宿主核心集合的规则见 `server/core-models.ts`：删除托管会删除它的账号，并解除用户授权里的对应项；删除模拟器或游戏会解除托管和账号上的关联；仍被队列、工作流或计划使用的对象拒绝删除。

## 应用更新发布源

将 AUTO-MASC 安装包及发行清单放在受信的 HTTPS 地址，在「应用更新」设置清单 URL。清单需要包含 `version` 和 `assets` 数组。每个 `assets` 项包含 `platform`、`arch`、`name`、`url`、`size`（字节）和 `sha256`（64 位十六进制字符）。`platform` 与 Node 的 `process.platform` 一致，如 `win32`、`darwin`、`linux`。`arch` 使用 `x64` 或 `arm64`。检查时会按宿主平台和版本选择安装包，文件大小和摘要核对通过后才提供下载。安装由用户关闭应用后运行对应安装包。

## Runtime 在线更新

Desktop 初次启动引导用户从 npm 选择 Runtime 和可选专项。独立命令行部署可用发行版 `auto-masc --init-environment` 创建相同的受管项目，参数后可跟选装插件包名。普通源码调试实例不执行受管环境安装。

也可从源码仓执行 `corepack yarn plugin:version maa latest` 预检。第一个参数支持官方插件 ID、完整 npm 包名或 `@auto-mas/runtime`。使用管理员令牌 `MAS_TOKEN` 和相同的 `--url <WebUI 地址>` 访问目标实例。核对变更与警告后运行 `corepack yarn plugin:version --apply <预检 ID>`。新的可应用预检会替换旧计划，托盘的只读预检不会替换计划。

`corepack yarn plugin:version --rollback --confirm` 请求切换到上一整套程序，数据库和用户配置不会回滚。该命令无法单独回退一个插件。需要特定版本时可用 `corepack yarn plugin:version maa 0.4.0` 重新预检。

当前环境位于 `MAS_DATA_DIR/environment/releases/<ID>`，启动记录位于 `environment/state.json`。插件市场预检目标 Runtime 及选装插件的对等依赖，已锁定而不兼容的版本需要先处理。Runtime 通过 `npm view` 核对启动协议与插件元数据。需要联动的未锁定插件会加入同一次 `npm install --package-lock-only --save-exact --strict-peer-deps`。若最新版本仍有冲突，需手动指定兼容版本再预检。确认后执行 `npm ci`，检查共享库并等待重启。应用更新页面只管理桌面发行版。

启动器在候选失败时保留旧环境。切回上一套程序不会撤销配置和数据库迁移。跨版本升级前备份数据目录及外部数据库，恢复时核对数据版本。

Runtime 的 `autoMasRuntime.launcher` 与 `server/environment-install.ts` 的 `launcherProtocol` 声明启动协议。修改启动环境、入口或 IPC 契约时验证 Desktop 和命令行启动器，并在不兼容变更时提升协议版本。

## 验证

主仓类型检查覆盖宿主源码、宿主测试和浏览器测试。独立插件仓各自运行 `corepack yarn typecheck` 检查插件源码。拆仓前保留的适配器、社区和日志测试继续由主仓执行，`npm test` 会从校验过的插件包解析旧导入路径。首次运行时先准备插件归档。已显式配置的 `MAS_OFFICIAL_PLUGIN_WORKSPACES` 会让这些测试使用相应检出的 `dist`，更新源码后先在对应插件仓重新构建。

```sh
corepack yarn prepare:plugins
npm test
npm run typecheck
npm run build
npx playwright install chromium
npm run test:browser
```

浏览器测试可以用 `MAS_BROWSER_EXECUTABLE` 指向已安装的 Chromium 或 Edge。它使用临时数据目录，验证纯浏览器脚本执行以及桌面、平板和窄屏布局。

Windows 桌面安装和覆盖升级的验收流程见桌面项目。 [桌面项目](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Desktop)

## 队列扩展与调度事件

插件可以在队列编辑页追加自己的字段，宿主只负责保存和校验，不解释含义。

- `mas.queue-extensions`：`register(pluginId, [{ key, label, kind, options, default, min, max, step, hint, section, visibleWhen }])`，返回注销函数。每个插件登记一次，`key` 只需在本插件内唯一。字段是 `Field`，`kind` 只能是 `text`、`number`、`boolean`、`select`，`section` 是所在分组；登记时按 `checkFields` 检查声明，保存时按 [contracts/ui.md](contracts/ui.md) §2.4 校验，隐藏字段只保存默认值。值保存在队列的 `extensions[pluginId]` 下，登记时同时作为该插件对 `queues` 模型的扩展 schema，任何途径写入队列都会校验；插件卸载后原值保留。读取时用 `queue.extensions?.[pluginId]?.[key]`，可扩充 `MasExtensions['queues']` 声明类型。类型从 `@auto-mas/plugin-sdk/server/queue-extensions` 导入。
- 队列自带 `scriptBefore` / `scriptAfter`：队列开始前、结束后各运行一次，后置脚本在任务失败时也运行。脚本失败只发通知（`mas/queue-script-failed`），不中断队列。账号同名字段含义相同，按文件后缀选择启动方式，细节见 `server/user-scripts.ts`。
- `mas/scheduler-idle`：所有队列与运行都结束时触发，带 `cancelled`（最后一个队列是否被用户停止）。电源动作等“全部做完之后”的功能订阅它。
- `mas/queue-finished`：每个队列结束时触发。
- `Scheduler.upcoming()`：返回接下来会自动触发的队列时间（每周时段与间隔，不含启动触发），供唤醒等功能使用。

电源动作与定时唤醒由 `plugin-desktop-session` 实现，以 Windows 为主：Linux 与 macOS 的关机、重启、睡眠尽力支持，其余（macOS 休眠、非 Windows 的定时唤醒、原版的“重启自身”）未做。

## 运行历史的占用与清理

运行历史不设次数、天数或大小上限，也不自动清理。运行记录与它的 OBS 失败回放视为同一份数据：「运行历史」页显示两者合计的占用，由用户手动删除单条记录，或按“多少天前”批量清理已结束的运行；删除记录时回放文件一并删除，仍在运行的任务不能删除。实现见 `server/history-storage.ts`。

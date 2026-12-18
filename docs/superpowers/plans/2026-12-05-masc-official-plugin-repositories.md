# MASC 官方插件一次性拆仓实施计划

编制日期为 2026-12-05。本文用于审阅和后续执行。目标是将 61 个现有官方插件的维护归属一次确定，19 个留在主仓，42 个迁入 8 个独立 GitHub 仓库。迁移可以分仓开分支、分功能提交、依次发布依赖。用户在同一次正式发行中得到完整切换。

**方案依据**为本次讨论确定的主仓职责，以及基线代码 `AUTO-MAS-Cordis@d77a0c8a`。技术栈沿用 Node.js 24、Yarn 4 工作区、Cordis、TypeScript、Vue/Vite、npm 和现有 Electron 桌面壳。建议由我协调主仓与发行变更，可独立的插件族并行实施，再集中做跨仓验收。维护者主要管理 8 个功能仓，用户按原来的插件粒度安装和更新。

## 1. 仓库和包的归属

以下名称是拟建仓名，目标组织为 `AUTO-MAS-Project`。每个插件在所属仓的 `plugins/<现有 ID>/` 中拥有入口、包清单、资源和版本。每个仓有自己的 Git 历史、Yarn 锁文件、构建及发布工作流。可见性建议沿用公开主仓的设置，正式建仓时以确认的可见性为准。

| 仓库 | 数量 | 完整插件 ID | 维护职责 |
| --- | ---: | --- | --- |
| AUTO-MAS-Cordis | 19 | `storage`、`setup`、`auth`、`webui`、`plugins`、`data-management`、`script-manager`、`execution`、`scheduler`、`general`、`games`、`emulators`、`scripts`、`plans`、`history`、`desktop`、`updates`、`hmr`、`notification-center` | 宿主、首次启动、托管执行、通知中心、Electron 桥接 |
| AUTO-MAS-Cordis-Adapters | 15 | `maa`、`baah`、`bettergi`、`zenless`、`okww`、`oknte`、`whimbox`、`m9a`、`mss`、`hsr`、`maaend`、`src`、`maafw`、`maa-updates`、`maafw-projects` | 游戏专项和 MaaFramework。共享的项目解析、worker 和原生执行支持在本仓维护 |
| AUTO-MAS-Cordis-Devices | 7 | `devices`、`emulator-mumu`、`emulator-ldplayer`、`emulator-modavd`、`desktop-session`、`virtual-display`、`obs-replay` | 设备发现、厂商驱动、Windows 会话、虚拟显示和 OBS 录制 |
| AUTO-MAS-Cordis-Notifications | 7 | `notifications`、`notification-windows`、`notification-smtp`、`notification-satori`、`notification-qqbot`、`notification-serverchan`、`notification-cmcc` | 通知渠道。Webhook 的历史 ID 是 notifications |
| AUTO-MAS-Cordis-Console | 6 | `home`、`settings`、`appearance`、`logger`、`market`、`theme-suzuran` | 首页、设置、日志、市场界面、外观和主题。宿主保有安装与恢复能力 |
| AUTO-MAS-Cordis-Storage | 3 | `storage-mysql`、`storage-postgres`、`storage-mongodb` | 远程数据库驱动。SQLite、事务、迁移协调和恢复归主仓 |
| AUTO-MAS-Cordis-Workflows | 2 | `blockly`、`node-module` | 工作流扩展。Blockly 编排与 Node 节点运行需要一起联调 |
| AUTO-MAS-Cordis-Community | 1 | `community` | 游戏社区账号、签到及配套页面 |
| AUTO-MAS-Cordis-MCP | 1 | `mcp` | 对外 MCP 协议、工具声明与接口适配 |

另有两个现成的仓参与交付。桌面壳继续由 `AUTO-MAS-Cordis-Desktop` 打包。`AUTO-MASC-Plugin-Center` 已经从 npm 生成带历史版本的 JSON 目录，继续负责市场展示。组织内既有的 MAA、M9A、MuMu 等适配器仓按原用途维护，本次使用带 Cordis 前缀的新仓名，避免占用旧项目。独立 Ping 示例维持原来的独立开发和分发方式。

## 2. 执行时要保住的行为

- **插件身份。** 逐项记录旧 ID、当前 npm 包名、旧包名别名、ABI、启停状态、配置实例与所属权限。例如 `notifications` 对应 `@auto-mas/auto-mas-plugin-notification-webhook`，`maa` 对应 `@auto-mas/auto-mas-plugin-adapter-maa`。用户升级后仍能用原账号、托管、计划、路由和页面书签。
- **发行组成。** 当前 Runtime 有 23 个默认插件，其中 `home`、`settings`、`appearance`、`logger`、`market`、`devices` 六个会外迁，仍要随发行可用。首次初始化清单另列了 18 个包。两份列表分别校验。桌面条件加载、HMR 开发开关、可选插件和兼容发行分别走现有路径。
- **可复现。** 用户安装 npm 产物，开发者从 Git 检出源码。主仓从实际 tarball 取得版本和 SHA-512，生成发行锁。带独立包名的 npm 版本一经使用就视为不可覆盖，文件字节发生变化就升版。
- **版本控制。** 按功能作中文 Conventional Commit，空行后使用条目正文。可在本地编写和运行测试。逐仓检查暂存内容和推送差异，本次提交排除测试用例、运行数据、账号、环境文件、凭据和构建缓存。
- **成功条件。** 每个 ID 恰有一个源码归属，8 个仓均可独立检出构建。只检出主仓也能用已发布依赖构建 Runtime。新装、跨版本升级、市场回滚、远程存储冷启动和桌面安装均有对应验收记录。

## 3. 工作顺序、文件与验收

### 任务一　锁定迁移基线并建立跨仓清单

- [ ] 在独立检出目录工作。记录本地主仓 HEAD、远端默认分支和最近实际发行版本的 SHA。当前主仓比本地跟踪引用多一个桌面功能提交，另有四个未提交测试文件。对桌面壳也记录远端、发布标签及未提交差异，保留原工作目录供维护者继续使用。
- [ ] 从 `server/builtin-sources.ts`、`packages/plugins/*/package.json`、`packages/runtime/package.json`、`auto-mas.yml` 和已发布索引生成逐 ID 对照。记录包版本、别名、来源、依赖宿主的服务、必需资源、预装策略、已发布归档摘要。60 个源码表条目加单独的 HMR 应与 61 个插件清单完全一致。
- [ ] 建立旧版干净安装和含历史数据的两份隔离样本。记录启停、账号授权、保存的插件配置、已选插件发行版和默认包清单。运行原有类型检查、打包和相关测试，区分基线失败与迁移引入的问题。
- [ ] 验收输出为 61 行对照表、实际发行基线、旧包与运行时可恢复的位置，以及逐仓待迁路径。后续每次替换都用同一份基线比较。

### 任务二　把官方插件登记、开发源码和发行锁拆成三个职责

- [ ] 在主仓从 `server/builtin-sources.ts` 分离官方身份清单，只保存稳定 ID/别名、归属、装配策略等元数据。源码入口表仅列主仓拥有的 19 个插件。市场公开索引供检索，宿主自己的官方登记和版本校验决定某个包能否走官方入口。
- [ ] 调整 `server/builtin-loader.ts`、`server/plugin-releases.ts`、`server/app.ts` 和 `server/plugin-workspace.ts`。兼容现有官方 ABI 1 的工厂、普通第三方 Cordis 入口、源码热重载、已暂存版本、上版和随包版的回退。检查由旧包名安装的档案仍指向同一 ID。
- [ ] 支持独立检出插件仓联调。开发者显式选定本机可信的仓根，读取其工作区插件清单并指定调试的官方包。普通 `external/` 模块沿用现有本地身份。只有使用可信开发覆盖时才按官方 ID 替换，退出调试后回到同一份正式包。开发期热重载和升级回归分别使用隔离数据目录。
- [ ] 验收用例涵盖官方源和普通第三方源重名、别名、ABI 不兼容、可选包缺失、默认包损坏、失败后回到旧版，以及官方开发覆盖被移除。启动与市场不能仅凭包名前缀提升一个本地包的权限。

### 任务三　确定外仓实际需要的公共接口

- [ ] 从现有服务导出插件使用的最小公共类型或工具。需要跨仓发布时，在主仓设 `packages/plugin-sdk/`，复用 Cordis 和宿主提供的服务实例。核实外仓独立构建只依赖声明过的包，消除对主仓 `../server/*`、打包后的私有文件及绝对磁盘路径的导入。
- [ ] 通知中心公开渠道注册、消息和投递结果。适配器注册公开托管执行、生命周期、账号与目标选择所需的接口。设备注册覆盖发现、配置、准备、清理。UI 沿用 `mas.ui` 的页面、路由、查询和动作注册，补足 MAA 自定义账号字段和模拟器驱动配置的前端扩展点。
- [ ] 鉴权、凭据读写、下载和任务控制通过已授权的宿主服务调用。社区和通知需要共享的凭据能力由主仓继续提供。MCP 对每个对外操作保留原主体权限和脚本范围。正式对外接口记录兼容范围，旧包经过新 Runtime 验证后再选 ABI 变更策略。
- [ ] 用独立通知渠道和带 Vue 页面的插件作为联调样本，在空目录安装打包产物，验证启用、配置、发送或查询、停用、重载和清理。随后依同一接口完成全部 42 个插件。

### 任务四　为八个功能族建立 Git 仓并完成源码迁移

- [ ] 以 `AUTO-MAS-Project` 为 owner 预检逐仓名称、可见性、默认分支和当前身份的创建权限。对同名仓核查用途和历史，已有项目不执行覆盖推送。
- [ ] 建立八个本地独立 Git 仓。每个仓放根清单、锁文件、Node 版本要求、许可证、README 和插件工作区。迁入插件实现、资源和维护脚本，在首个提交记录来源主仓、基线 SHA 和原路径；保留原作者和许可信息，避免导入整个宿主的无关历史或测试用例。
- [ ] 为八个本地仓分别创建对应的 GitHub 空仓，设置 `origin`，推送初始分支。逐仓回读 owner、完整 URL、可见性、默认分支和远端 SHA。遇到网络中断时优先查询仓库和分支是否已创建，从最后成功的仓继续。主仓、桌面壳、市场目录复用已有远端。
- [ ] 增加每仓独立安装、构建、打包工作流，发布精确到 workspace。归档中带齐生产依赖、客户端及原生资源，核对 npm 包名、`autoMas.id`、入口和服务兼容性。正式发布身份按现有 npm scope 授权配置。移交交付表记录八个 GitHub 链接及每个包的源码链接。

### 任务五　按功能仓完成代码切换

| 功能仓 | 要一起迁的实现 | 可判定的验收 |
| --- | --- | --- |
| Notifications | Webhook 历史包名、各渠道 schema 与依赖、QQ Bot 页面、Windows 通知桥接调用 | 所有渠道可登记、配置和停用。验证 SMTP 成败、HTTP 渠道错误处理、QQ Bot 页面，并用桌面宿主验证 Windows 渠道 |
| Adapters | 从 `server/game-plugins/`、`server/maa/` 和共用入口拆出真正归属各专项的源码。MaaFramework 项目解析、原生与 Node worker 供同仓包共享，`general` 仍在主仓 | 逐一加载 15 个包，扫描旧项目并读取账号覆盖配置。跑通代表性通用、MAA、MaaFramework 项目及 M9A/MSS 托管；涉及真实环境的专项逐条记录实测范围 |
| Devices | 外迁的设备页、三家模拟器的发现、实例操作、厂商校验与配置 UI、桌面分身和原生助手、虚拟显示脚本、OBS 回放。执行器依赖的通用 ADB 连接、资源互斥和注册表留在主仓 | 三家驱动可独立装卸。缺少厂商插件时通用任务仍可运行。实测 ADB 断开重连、Windows 子会话、虚拟显示启停和 OBS 文件回放 |
| Console | 外迁首页、市场、日志、设置、外观和主题资源。按 `web/plugin-views.ts`、Vite 入口和打包表迁移客户端，保留页面 URL 和已有权限 | 浏览器与桌面可首次打开控制台、设置和市场、切主题、读日志，并能在故障后恢复。仅检出主仓时验证预装包页面与资源 |
| Storage | 每个驱动按现有 ABI 导出 `driver`，生成完整归档。主仓保留启动前解析、SQLite、迁移、离线分发及恢复 | 三种真实数据库分别建库、重启、迁入迁出并校对数据。已配置远程库的实例在离线且有随包或缓存驱动时能启动。坏版本或摘要不符时给出可恢复结果 |
| Workflows | Blockly 编辑器、媒体和节点发布及 Node 节点执行，调度和工作流引擎保留主仓 | 用旧工作流打开、编译、发布、关掉页面后执行并在历史里看到每个节点结果；已锁定的节点版本继续生效 |
| Community | 业务实现、社区页面、验证页 HTML/JS、日历和归档资源；通过主仓服务处理凭据 | 隔离副本读取已有账户关系，验证到期或缺凭据路径、登录回调、签到计划、通知和重载。需真人操作的外部验证单独记录 |
| MCP | 协议依赖、工具清单、配置和与宿主的路由适配 | 通过正常 MCP 客户端连接，列举工具，分别验证授权与未授权主体的操作范围，卸载后路由释放 |

八个仓齐备后再从主仓移除对应源码及静态导入。清理脚本前先检查保留插件的依赖图，特别是 `games/emulators/execution`、共享凭据、初始化和数据库启动链。检查主仓构建产物未再次打入外迁实现的私有副本；为离线启动随包附带的正式驱动产物单列记录。

### 任务六　重写发行装配并完成升级演练

- [ ] 修改 `scripts/build-packages.mjs`、`scripts/pack-plugins.mjs`、`scripts/setup-release.mjs` 和 Runtime 清单。19 个本仓插件使用本仓构建结果，42 个外仓插件可从已构建归档和发行索引读取。运行时默认依赖中的外仓包使用可解析版本；保留 `MAS_COMPAT_PLUGIN_BUNDLE` 的既有装配行为。
- [ ] 发行清单记录 npm 名、版本、SHA-512 和源码提交。旧归档复用已经发布的原字节；新归档在隔离目录验证后以同一份字节用于发布和校验。设置向导兼容旧 YAML、既有配置与 npm 镜像，预装来源仍可区分。
- [ ] 用本地归档或隔离 registry 完整演练发布顺序：共享依赖 → 所有变更插件 → 核对每个版本和完整性 → 锁定 Runtime、初始化清单和离线驱动 → 桌面壳。某一仓失败可重跑该仓，统一发行锁仅指向全部验证完成的一组包。
- [ ] 在新目录运行各仓 `corepack yarn install --immutable` 及其构建/打包脚本；主仓运行 `corepack yarn typecheck`、`corepack yarn build`、`corepack yarn build:packages`、`corepack yarn pack:plugins` 与相关现有测试。以空 npm 项目安装 Runtime 和候选已锁定依赖，启动 `auto-masc`，通过真实 UI 安装、启用、升级、重启和回退。
- [ ] 对复制的旧安装执行原位升级，检查 61 个身份映射、六个跨仓默认包、路由和已有历史。再注入坏归档、缺失或不兼容的插件，验证旧版本回退、重新启动和 `MAS_IGNORE_PLUGIN_RELEASES=1` 恢复。第三方 Ping、非官方本地工作区的身份与独立安装也需回归。

### 任务七　桌面、市场和正式切换

- [ ] 在 `AUTO-MAS-Cordis-Desktop` 的独立检出中，以已确认的远端发行基线更新 Runtime、桌面插件和 npm lock。运行 `npm ci`、现有打包或 CI，核对 Win x64、Linux x64、macOS x64/arm64 构建。实际执行 Windows 全新安装及覆盖升级，检查首次向导、托盘、通知、WebUI、断网重启；其他系统记录真实运行或仅完成构建的证据。
- [ ] 在 `AUTO-MASC-Plugin-Center` 核对新包元数据、历史版本和下载摘要，同一包只有一条目录记录。目录的 npm 搜索和定时刷新有延迟，运行时默认装配依赖精确发行锁；公开目录刷新后再做一次真实市场安装和回退。
- [ ] 在核准的正式发行窗口按演练顺序发布。GitHub 创建仓库、推送源码、npm 正式发布及桌面 Release 在交付记录中分别签收。正式发布权限或 npm 人工认证尚未取得时，记录已完成的仓、commit、tarball 和缺哪一步；可用的本地和 GitHub 验收继续完成。
- [ ] 出现无法启动、官方身份丢失、权限异常、存储打不开或回退失败时，停止推进新发行锁。新安装切回之前验证的稳定组合，已升级实例根据故障回退插件或 Runtime/桌面版。涉及数据库格式变化时先用迁移前副本验证恢复。保留旧包、旧版本索引、历史提交和完整性记录以供重试。
- [ ] 最终逐项列出 8 个 GitHub 仓和各自 SHA、19/42 清单、61 个包的选定版本、已发布包、Runtime/桌面产物、默认/可选/离线测试矩阵及回退演练结果。按包区分真实设备验证、模拟服务验证和代码检查。取得正式发行和实测证据后再宣布切换完成。

## 4. GitHub 建仓条件

已核对当前连接身份为 `Alirea10`，连接器报告对现有 `AUTO-MAS-Cordis` 和 `AUTO-MAS-Cordis-Desktop` 有管理权限。当前连接器提供仓库读取和开发操作，未提供创建仓库的操作；当前执行环境中也未找到可调用的 `gh`。组织允许此身份创建指定可见性仓库的策略尚待验证。

执行时优先使用已登录且拥有创建权限的组织网页；也可以使用已授权的 GitHub CLI 或官方 REST 创建接口。只通过标准登录流程进行认证。组织策略如限管理员建仓，现有仓的管理权限不能替代该授权。交付记录以实际远端 URL、owner、可见性和推送 SHA 为准。当前为计划阶段，8 个远端尚未创建。

[现有主仓](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis) · [桌面壳](https://github.com/AUTO-MASC-Project/AUTO-MAS-Cordis-Desktop) · [插件市场目录及更新机制](https://github.com/AUTO-MASC-Project/AUTO-MASC-Plugin-Center/blob/main/README.md) · [GitHub 组织仓库创建接口](https://docs.github.com/en/rest/repos/repos#create-an-organization-repository)

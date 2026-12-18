# 运行环境插件实施计划：合并模拟器与游戏管理，新增脚本程序和 Mirror酱

编制日期为 2026-12-15，同日第二版，用于审阅和后续执行。

目标：

1. 把核心插件 `emulators`（模拟器管理）和 `games`（游戏管理）合并为核心插件「运行环境」。
2. 在同一插件内新增「脚本程序」，作为托管的一等关联：登记已安装的脚本程序，识别版本，检查和执行更新，并承担运行前更新。
3. 新增核心插件「Mirror酱」，提供按官方文档实现的查询和下载，以及全局 CDK。

**前提**：软件处于仅开发者本人使用的测试阶段，允许破坏性变更。本计划不做旧数据迁移、别名、退役 ID 表和旧宿主回退。旧名称、旧入口、旧包和重复实现一律删除，外部插件仓随主仓一起改到新契约。

## 1. 决策

| 决策 | 内容 |
| --- | --- |
| 运行环境插件 | ID `environment`，显示名「运行环境」，主仓核心插件，源码 `server/environment/` |
| 运行环境服务 | 单一服务 `mas.environment`，下设 `emulators`、`games`、`installations` 三个分区和 `prepare()`、`resourceKeys()`。删除 `mas.emulators`、`mas.games` |
| 页面 | `/emulators`、`/games`、`/installations`，页面 ID 与查询、动作名（`emulators.*`、`games.*`、`installations.*`）按分区命名，不随插件 ID 改名 |
| 存储集合 | `emulators`、`games`、`installations`。集合是数据名称，不随插件 ID 改名 |
| 模拟器驱动 | 统一为 `emulators.registerDriver(kind, driver)`。宿主不再内置雷电、ModAVD 的命令行知识，管理程序路径、附加字段、实例维护、发现规则和准备流程都由驱动提供；宿主导出通用的 `prepareManagedInstance()` 供按实例启停的驱动复用 |
| Mirror酱 | 独立核心插件 `mirrorchyan`，服务 `mas.mirrorchyan`，插件配置放全局 CDK（`role('secret')`） |
| 托管与脚本程序 | 托管新增 `installationId`，与 `emulatorId`、`gameId` 并列。声明了 `installation` 的专项删除自己的安装路径字段，运行时从 `script.installation` 读取 |
| 运行前更新 | 由脚本程序配置，在 `environment.prepare()` 中作为「更新脚本程序」阶段执行。删除各专项的运行前更新字段和 `auto-update.ts` |
| 通用更新流程 | 宿主实现 Mirror酱下载、校验、解压、增量包处理、备份与回滚。专项只描述资源，特殊安装流程才覆盖 `install` |
| `script-manager` | 插件 ID 改为 `hosting`，显示名「托管服务」。服务名 `mas.scripts` 本次不动，见第 9 节 |
| `maafw-projects` | 删除自有的副本登记、更新和历史版本，改为 maafw 项目的脚本程序提供者，只保留 Agent 环境准备 |
| `maa-updates` | 删除，MaaCore 和资源更新改由 MAA 提供者在「更新脚本程序」阶段完成 |

## 2. 代码现状

- **两插件同源**：`server/targets.ts` 同时包含 `Emulators`（359 行起）和 `Games`（546 行起），入口都是 `server/builtin-plugins/targets.ts`。
- **准备流程在 `Games` 里**：`Games.prepare()`（592 行）同时执行模拟器和游戏阶段，`resourceKeys()` 给出两者的互斥键。`execution` 只注入 `mas.games`（`server/builtin-plugins/execution.ts:24`）。
- **页面共用 `profilePanel()`**（801 行），内部按 `id === 'emulators'` 分支。前端两个视图都指向 `web/plugin-pages/TargetsPage.vue`，另有 `EmulatorDiscovery.vue`、`EmulatorInstances.vue`。
- **旧 ID 和集合的引用点**：
  - `server/builtin-sources.ts`：`pluginRepositories`、`builtinSources`、`corePlugins`、`defaultPluginIds`
  - `server/builtin-loader.ts:41`、`server/app.ts:841`、`web/App.vue:78`、`web/plugin-views.ts:11-12`
  - `server/backup.ts:9`、`server/setup-flow.ts:28`、`server/hosted-access.ts:116`、`server/run-pages.ts:49`、`server/shared-hosted-pages.ts`、`server/migration/index.ts`、`server/script-manager.ts`
  - `packages/plugins/emulators`、`packages/plugins/games`、`packages/plugin-sdk/src/server/targets.ts`、`emulator-*.ts`
- **外部使用者**：
  - `plugin-emulator-{mumu,ldplayer,modavd}` 调用 `registerMumu/registerNative`。
  - baah、bettergi、maaend、oknte、okww、src、whimbox 的 `native-config.ts` 读取两个服务。
- **Mirror酱实现分散且与官方文档有出入**：
  - `plugin-maafw-projects/src/lib/maa/mirror-chyan.ts` 按本机平台固定传 `os=win|macos|linux`、`arch=x86_64|arm64`。官方规范值是 `windows|linux|darwin|android` 和 `386|amd64|arm|arm64`，而且只有资源区分平台时才传。
  - 无 CDK 时不传 `cdk`，官方要求始终传 `cdk=`。
  - 缺少错误码 8009 和 `code < 0` 的处理。
  - 增量失败回退时会再查一次，符合「链接过期时重新请求」，但计划里要明确只在必要时发生。
  - `plugin-baah/src/lib/game-plugins/baah-update.ts` 另写一份（rid `BAAH`）。
  - maafw、m9a、mss 各带一份逐字节相同的 `shared/maa/auto-update.ts`，CDK 按托管保存。
- **原版对齐**：`app/models/config/setting.py:476` 全局加密 CDK；`script.py:666,1389` 的 MaaEnd、BAAH「留空使用全局 CDK，无 CDK 使用 GitHub」。
- **可用的加密配置**：插件配置 `role('secret')` 由宿主加密保存（`server/schema.ts:93`）。
- **安装路径分散**：`native.ts` 的 `command`、MAA 的 `guiCommand`、maafw 系的项目目录等，宿主无法得知哪个字段是安装路径。

## 3. Mirror酱官方约定（摘自 MirrorChyan/docs）

- 接口：`GET https://mirrorchyan.com/api/resources/{rid}/latest`，参数 `current_version`、`cdk`（始终传，可为空）、`os`、`arch`、`channel`（`stable`/`beta`/`alpha`）、`user_agent`（客户端来源标识，`mirrorchyan_web` 为保留值）。
- `os`/`arch` 必须与资源上传配置匹配，不能一律附上本机平台，否则可能返回 404（8001）。
- 成功时读 `data.version_name`、`release_note`、`url`、`sha256`、`filesize`、`update_type`、`cdk_expired_time`。**不能用 `url` 是否存在判断有无更新**，先比较版本。
- 只查版本不扣次数，请求到下载地址才扣。每次检查只调用一次 `/latest`；下载用单连接，不分片；`url` 有时效，不持久缓存。
- 错误：同时检查 HTTP 状态和 JSON `code`。7001–7005 为 CDK 问题，8001 当前平台或通道无包，1001、8002–8004 为参数错误，8009 为流程测试 CDK 不能下载，1 以 `msg` 为准，`code < 0` 为严重错误。未知码要兜底。
- 增量包：`changes.json` 含 `added`、`modified`、`deleted`、`added_dir`、`deleted_dir`，缺失字段按空列表；先删文件，再从深到浅删目录，再写入；拒绝绝对路径、`..`、盘符、UNC 和越界链接；失败要恢复完整旧版本，不能保留旧版本号继续叠加增量。
- 安全：CDK 掩码显示；不进日志、配置导出、遥测；不能输出完整请求 URL 或下载链接。
- 设置页提供 Mirror酱网页入口，可附 `source=<应用>_<位置>` 统计付费来源。

## 4. 第 1 阶段：运行环境插件（主仓）

**4.1 源码结构**（删除 `server/targets.ts`、`server/builtin-plugins/targets.ts`，SDK 的 `targets.ts` 改为 `environment.ts`）

| 文件 | 内容 |
| --- | --- |
| `server/environment/index.ts` | 插件声明、服务装配 |
| `server/environment/emulators.ts` | 模拟器配置、驱动注册、发现、实例维护、截图 |
| `server/environment/games.ts` | 游戏配置（ADB / 桌面 / Starward） |
| `server/environment/installations.ts` | 脚本程序登记、提供者注册、检查与更新（第 3 阶段） |
| `server/environment/prepare.ts` | 运行前准备：更新脚本程序 → 模拟器 → 游戏，以及资源键 |
| `server/environment/pages.ts` | 三个分区共用的配置页，不再按 ID 分支 |
| `server/environment/host.ts` | 进程、ADB、桌面窗口等主机操作（原 `TargetHost`） |

`emulator-connection.ts`、`emulator-discovery.ts`、`emulator-managers.ts` 移入同一目录并改名为 `connection.ts`、`discovery.ts`、`managed-instance.ts`；`starward.ts` 原名移入。新增 `android.ts` 承载 ADB 应用操作。

**4.2 服务契约**

```ts
type Environment = {
  emulators: EmulatorRegistry      // get/list、registerDriver(kind, driver)、discovery、operate、screenshot、instances
  games: GameRegistry              // get/list
  installations: InstallationRegistry  // 第 3 阶段
  /** 执行器唯一入口：按托管选择准备运行环境，返回填好连接和安装信息的托管快照与收尾函数 */
  prepare(script: Script, options: PrepareOptions): Promise<{ script: Script; close(): Promise<void> }>
  resourceKeys(script: Script): string[]
}
```

- MuMu 驱动与雷电、ModAVD 统一为 `registerDriver(kind, driver)`，删除 `registerMumu`、`mumuDriver()`、`register(kind)` 和 `available` 预留集合。
- `prepare()` 的阶段名改为 `installation`、`emulator`、`game`，由 `execution` 按顺序显示。
- `execution` 注入 `mas.environment`，删除对 `mas.games` 的依赖。

**4.3 登记与打包**
- `builtin-sources.ts`：用 `environment` 替换 `emulators`、`games`；`script-manager` 改为 `hosting`。
- `builtin-loader.ts:41`、`app.ts:841`、`App.vue:78`、`plugin-views.ts` 同步改名。
- 新建 `packages/plugins/environment/package.json`，删除 `packages/plugins/emulators`、`games`；`script-manager` 目录改为 `hosting`。
- 前端：`TargetsPage.vue` 改为 `EnvironmentPage.vue`，按分区渲染；模拟器发现和实例页随之改路由。
- 版本：在 master 0.11.7 / SDK 0.1.7 之上发 Runtime 0.11.8、SDK 0.1.8（测试阶段不按严格语义化跳到 0.12 / 0.2）。改动过的外部插件 SDK 范围 `~0.1.8`、Runtime peer `^0.11.8`。
- 集合名 `emulators`、`games` 不变，`backup.ts`、`setup-flow.ts`、`hosted-access.ts`、`run-pages.ts`、`shared-hosted-pages.ts` 无需改动。原版迁移为托管模拟器写入 `kind` 和 `emulatorInstance`。

**4.4 验收**
- 本地运行相关单测，改动的断言不提交。
- 清空开发数据目录后启动，用开发账号登录，在三个页面新建配置。
- 启用 emulator-mumu 和 baah，跑一次托管，核对运行详情中的阶段和资源互斥。
- `corepack yarn build:packages`，检查 `environment`、`hosting` 包内容。

## 5. 第 2 阶段：Mirror酱插件（主仓）

**5.1 服务**：`server/mirrorchyan.ts`，提供 `mas.mirrorchyan`。

```ts
type MirrorResource = {
  rid: string
  /** 只有资源按平台上传时才填写；值为官方规范值 */
  platform?: { os?: 'windows' | 'linux' | 'darwin' | 'android'; arch?: '386' | 'amd64' | 'arm' | 'arm64' }
  packaging: 'archive' | 'installer'
}
type MirrorCheck = {
  version: string; releaseNote?: string
  download?: { url: string; sha256: string; size?: number; type: 'full' | 'incremental' }
  cdk: { state: 'none' | 'valid' | 'problem'; problem?: string; expiresAt?: number }
}
type MirrorChyan = {
  /** 每次只调用一次 /latest。archive 且给出 currentVersion 时请求增量包 */
  check(resource: MirrorResource, options: { channel?: 'stable' | 'beta' | 'alpha'; currentVersion?: string; cdk?: string; signal?: AbortSignal }): Promise<MirrorCheck>
  /** 单连接下载，校验大小和 sha256，失败删除文件 */
  download(download: NonNullable<MirrorCheck['download']>, directory: string, options?: { signal?: AbortSignal; onBytes?(current: number, total?: number): void }): Promise<string>
  compareVersions(remote: string, current: string): number
  /** 托管或脚本程序的 CDK 优先，留空用全局 CDK */
  resolveCdk(override?: string): string | undefined
}
```

- 错误统一抛 `MirrorChyanError { code, http, kind: 'cdk' | 'unavailable' | 'parameter' | 'network' | 'service' }`，提示文案按官方错误表；8009 归入 `cdk`。
- 查询只允许 `mirrorchyan.com`；下载必须 HTTPS，允许重定向。日志和错误中去掉 CDK，不记录完整 URL。
- `user_agent` 固定为 `AutoMascWebui`。
- 版本比较移植原版 `app/utils/common/mirrorchyan.py`：处理 `v` 前缀和预发布，无法解析时报错，不按字符串比较。

**5.2 配置与页面**：插件配置含 `cdk`（secret）、`proxy`（可选）。配置页说明 CDK 用途，附 `https://mirrorchyan.com/?source=automasc_webui_settings` 入口，显示 CDK 到期时间（取最近一次查询的 `cdk_expired_time`）。

**5.3 通用归档安装**：`server/mirrorchyan-archive.ts`，供脚本程序使用。
- 解压到临时目录，逐条目校验路径和链接。
- 完整包：整体替换安装目录前把旧目录移到备份位置，成功后保留一个旧版本，失败时还原。
- 增量包：校验 `changes.json` 全部路径，按「删文件 → 从深到浅删目录 → 写入」执行，失败时用备份恢复完整旧版本。
- 不动提供者声明的用户数据路径（`preserve`，见 6.2）。

**5.4 SDK**：`packages/plugin-sdk/src/server/mirrorchyan.ts` 导出类型。

**5.5 验收**（对照官方「上线前验收」清单）
- 本地单测：错误码分类、CDK 脱敏、`cdk=` 始终存在、平台参数只按资源描述传入、sha256 不符时拒绝、`changes.json` 越界路径被拒绝、增量失败后恢复、版本比较对照原版用例。
- 无 CDK 查询 BAAH，应返回版本且无下载地址。
- 有 CDK 的真实下载和增量更新需要用户提供 CDK，记录实际验证范围。

## 6. 第 3 阶段：脚本程序（主仓）

**6.1 数据**

```ts
type Installation = Row & {
  name: string
  kind: string                    // 提供者 ID
  path: string                    // 安装目录或可执行文件
  enabled: boolean
  version?: string
  update: {
    source: 'none' | 'mirrorchyan' | 'github'
    channel: 'stable' | 'beta' | 'alpha'
    cdk?: string                  // 密文令牌，留空用全局 CDK
    beforeRun: boolean
  }
  lastCheck?: { at: number; latest?: string; available?: boolean; error?: string }
}
```

**6.2 提供者契约**：`environment.installations.register(kind, provider)`，返回注销函数。

```ts
type InstallationProvider = {
  label: string
  pathKind: 'file' | 'directory'
  /** 识别路径是否属于此类程序，并读出版本 */
  inspect(path: string, signal: AbortSignal): Promise<{ version?: string; name?: string }>
  mirrorchyan?(path: string): MirrorResource | undefined | Promise<MirrorResource | undefined>
  github?(path: string): GithubResource | undefined | Promise<GithubResource | undefined>
  /** 更新时不得删除或覆盖的相对路径，如配置和日志目录 */
  preserve?: readonly string[]
  /** 默认使用宿主通用归档安装；安装包或特殊布局才覆盖 */
  install?(installation: Installation, artifact: InstallArtifact, context: InstallContext): Promise<void>
  /** 资源之外的更新步骤，如 MaaCore 资源热更新 */
  afterUpdate?(installation: Installation, context: InstallContext): Promise<void>
  discover?(signal: AbortSignal): Promise<{ name: string; path: string }[]>
  /** 详情页附加动作，如准备 Python Agent 环境 */
  actions?: InstallationAction[]
}
```

宿主内置 `executable` 提供者：任意可执行文件，只登记路径，不检查更新。

**6.3 托管契约**
- `AdapterSpec` 新增 `installation?: { kinds: readonly string[]; required?: boolean }`，声明此专项接受哪些脚本程序。
- 托管新增 `installationId`，编辑页由宿主渲染选择框（与模拟器、游戏选择并列），只列出匹配 `kinds` 的脚本程序。
- 运行快照包含 `script.installation = { id, kind, path, version }`，专项从这里读取安装路径。
- `configurationIssues()` 增加 `kind: 'installation'`；删除脚本程序时解除托管关联；运行中禁止删除和更新。
- `resourceKeys()` 加入 `installation:<id>`，同一脚本程序的更新和运行互斥。

**6.4 更新流程**（检查、手动更新、运行前更新共用）
1. 有 Mirror酱资源且来源为 `mirrorchyan`：调用一次 `check()`。版本不比本地新则结束。
2. 有新版本且有下载地址：下载、校验，交给 `install`（默认通用归档安装），再执行 `afterUpdate`，成功后写入新版本。
3. 有新版本但没有下载地址（未填 CDK 或 CDK 有问题）：有 GitHub 资源时改用 GitHub，否则提示需要 CDK。
4. 运行前更新失败时记录警告，沿用当前版本继续运行，与原版一致。

**6.5 页面**：`/environment/installations` 列表显示名称、类型、路径、当前版本、最新版本、更新源；行内提供检查、更新和提供者附加动作。新建页可选「自动发现」。权限沿用 `workspace.manage`。

**6.6 验收**
- 本地单测：快照填充、删除解除关联、运行中拒绝更新、运行前更新失败不阻断运行、无下载地址时回退 GitHub。
- 用测试提供者在临时目录验证完整包和增量包安装，用完删除。
- 浏览器：新建、检查、更新；托管选择脚本程序后运行一次。

## 7. 第 4 阶段：插件仓改造（各仓独立提交）

各仓 Runtime peer 下限提升到首次提供新接口的版本，不保留旧宿主回退。

| 仓 / 插件 | 改动 |
| --- | --- |
| Devices / `emulator-mumu`、`ldplayer`、`modavd` | 注入 `mas.environment`，改用 `emulators.registerDriver` |
| Adapters / 各专项 `native-config.ts` | 改读 `mas.environment`；声明 `installation.kinds`，删除自身安装路径字段，从 `script.installation.path` 读取 |
| Adapters / `maafw-projects` | 删除副本登记、更新、历史版本、自带 Mirror酱和网络代码；注册 `maafw-project` 提供者（`inspect` 读 interface.json，`mirrorchyan` 取 `mirrorchyan_rid` 和平台选项，`actions` 保留 Python/Node Agent 环境准备） |
| Adapters / `maafw`、`m9a`、`mss` | 删除 `auto-update.ts` 和运行前更新字段；声明 `installation.kinds: ['maafw-project']` |
| Adapters / `baah` | 删除 `baah-update.ts`；注册 `baah` 提供者（rid `BAAH`，GitHub 回退） |
| Adapters / `maaend` | 注册 `maaend` 提供者，对照原版 `script.py:666` 补 Mirror酱更新 |
| Adapters / `maa` | 注册 `maa-cli`、`maa-gui` 提供者；MaaCore 和资源更新放进 `afterUpdate` |
| Adapters / `maa-updates` | 整个插件删除，从 `builtin-sources.ts` 和发行清单中移除 |
| 其他专项 | 注册各自提供者，至少实现 `inspect` |

每个专项接入时用对应的 Mirror酱 rid 和平台配置实测一次无 CDK 查询。rid 和平台以资源实际上传配置为准，查不到的先只做 GitHub 或只登记路径。

## 8. 文档与契约

- `docs/development.md:352`：改写运行前准备与「运行环境」三分区，加入 Mirror酱和全局 CDK。
- `docs/adapter-contract.md`：新增 `installation` 声明、`script.installation`、`InstallationProvider`，删除专项自带更新的说明。
- `.claude/skills/auto-masc-development/` 与 `.agents/skills/` 的契约部分同步更新，同一任务内更新 Ping 示例说明。
- `docs/parity.md`：全局 CDK、运行前更新已对齐。

## 9. 后续事项

- **`mas.scripts` 服务改名**：`hosting` 插件提供的服务仍叫 `mas.scripts`，与「脚本程序」容易混淆。改名会触及所有专项，建议作为本计划之后的独立重构。

## 10. 提交拆分（主仓）

1. `refactor(environment): 合并模拟器与游戏管理为运行环境插件`
2. `refactor(hosting): 托管服务插件改名为 hosting`
3. `feat(mirrorchyan): 新增 Mirror酱查询、下载和全局 CDK`
4. `feat(environment): 新增脚本程序登记、更新与运行前更新`
5. `feat(hosting): 托管关联脚本程序`
6. `docs: 更新运行环境、脚本程序和适配器契约`

插件仓按第 7 节逐仓提交。测试用例只在本地运行，不提交。

## 11. 风险

- **第 1 阶段到第 4 阶段之间，外部插件全部不可用**：服务名和字段都改了。建议主仓第 1 阶段完成后立即改 Devices 仓和 `native-config.ts`，再进行第 2、3 阶段。
- **通用归档安装涉及删除文件**：`preserve` 声明不全会删掉用户数据。每个提供者接入时用真实目录核对，备份和回滚必须先于删除执行。
- **增量包依赖准确的本地版本**：`inspect` 读出的版本格式必须与上传版本名一致（如统一带 `v`），否则只能拿到完整包。

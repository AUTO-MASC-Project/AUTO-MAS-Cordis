# C8 脚本程序契约

> 状态：已实现。更新模块 `updater` 随下一个 Runtime 和 SDK 版本提供。
> 实现：`server/environment/installations.ts`、`server/environment/release-updater.ts`、`server/environment/installation-pages.ts`、`server/mirrorchyan.ts`。

## 0. 一句话

用户装好的脚本程序（MAA、BAAH、MaaFramework 项目、MaaEnd 等）由「运行环境」插件统一登记一次，多个托管引用同一份。版本检查和更新由专项的更新模块（`updater`）负责，宿主只负责登记、在运行前或手动触发时调用它、与运行互斥，以及保存和展示结果。

## 1. 解决的问题

- 程序路径散落在各专项的托管字段里（`command`、`projectPath`、`guiCommand`、BAAH 目录……），同一份安装在多个托管里各填一次。
- 每个专项各写一套下载和安装：MaaFramework 项目的托管副本和 Mirror酱客户端、BAAH 的更新器、独立的 `maa-updates` 插件。CDK 存放、下载校验、回滚和资源互斥各不相同。
- 更新和运行没有共同的互斥键，手动更新可能与正在运行的托管撞在一起。

## 2. 契约

### 2.1 数据

集合 `installations`，一行一份安装：

```ts
type Installation = {
  id: string; name: string
  kind: string            // 提供者 ID，如 'maa-cli'、'baah'、'maafw-project'；宿主自带 'executable'
  path: string            // 安装目录，或文件型提供者的可执行文件
  enabled: boolean
  version?: string        // 最近一次识别或安装的版本
  update: {
    source: 'none' | 'mirrorchyan' | 'github' | 'program'   // program：由程序自己更新
    channel: 'stable' | 'beta' | 'alpha'   // 稳定版；公测版 = 稳定版与公测版中较新者；内测版 = 三者中最新者
    cdk?: SealedField
    beforeRun: boolean                      // 运行前先检查并更新，登记时默认开启
  }
  lastCheck?: {
    at: number; source?: UpdateSource; latest?: string; available?: boolean; error?: string; note?: string
    releaseNote?: string                    // latest 的更新日志，最多 20000 字符
    channel?: MirrorChannel; platform?: string   // Mirror酱 实际回答的通道和 os/arch
    cdk?: { state: 'none' | 'valid' | 'problem'; problem?: string; expiresAt?: number }
  }
}
```

- 每份安装的 Mirror酱 CDK 由宿主密封（`FieldSecrets`，所有者 `{ kind: 'installation', id }`）。留空时使用 Mirror酱插件里的全局 CDK。
- 托管行保存 `installationId`。运行快照携带 `script.installation: { id, name, kind, path, version? }`，运行前更新后会刷新其中的 `version`。

### 2.2 提供者

专项插件注入 `mas.environment`，调用 `environment.installations.register(kind, provider)`。`kind` 须匹配 `/^[a-z][a-z\d-]{0,47}$/`，插件停用时随 effect 注销。

```ts
type InstallationProvider = {
  label: string
  pathKind: 'file' | 'directory'
  pathHint?: string
  inspect(path, signal): Promise<{ version?: string; name?: string }>     // 识别不了就抛错
  updater?: InstallationUpdater                                            // 专项的更新模块
  install?: InstallationUpdater['install']                                 // 没有 updater 的程序的全新安装，用 releaseInstaller()
  catalog?: readonly CatalogEntry[]                                        // 可从零安装的资源，需要 install 或 updater.install；由安装程序安装的除外
  discover?(signal): Promise<{ name: string; path: string }[]>
  actions?: readonly InstallationAction[]                                  // 行内的额外操作，如准备 Agent 环境、打开程序
}

type InstallationUpdater = {
  sources: readonly ('mirrorchyan' | 'github' | 'program')[]               // 用户可选的更新源，第一个是默认值
  defaultSource?: UpdateSource
  check(installation, context): Promise<UpdateCheck>                       // 只检查，不安装，不消耗下载次数
  update(installation, context): Promise<UpdateCheck & { updated: boolean }>   // 检查并安装，失败时抛错并保留旧版本
  install?(installation, entry, context): Promise<UpdateCheck>             // 全新安装 catalog 资源
}

type UpdateCheck = {
  current?: string; latest?: string; available: boolean; source: UpdateSource
  reason?: string                                                          // 没有安装的原因
  cdkProblem?: string; cdk?: CdkCheck; releaseNote?: string; channel?: MirrorChannel; platform?: string
}

type UpdateContext = {
  signal: AbortSignal; log(line): void
  current?: string                                                         // 刚识别到的版本
  root: string                                                             // 安装根目录
  mirrorchyan?: MirrorChyan                                                // Mirror酱插件启用时提供
  network: NetworkClient                                                   // 查询和下载用它，见 network.md
  cdk(): Promise<string | undefined>                                       // 本程序的 CDK，未填时为全局 CDK
  work: string                                                             // 仅 update 和 install：空的工作目录，结束后删除
}
```

`actions` 的 `run(installation, { signal, log, hold })` 执行期间占用这个程序。打开编辑器一类返回后程序仍在运行的操作调用 `hold()` 取得释放函数，在程序退出时调用；操作失败时宿主照常释放。只和一个安装目录有关的一次性工具做成这里的操作，不放进插件的设置页。

- 脚本专项应当提供 `updater`，使托管在启动前先检查更新，有更新就先更新。确实没有可查询来源的程序只登记路径，页面上不显示更新设置，并在第 3 节的表格里写明。
- 发布在 Mirror酱 或 GitHub 的程序直接用 SDK 的 `releaseUpdater()`（`@auto-mas/plugin-sdk/server/environment`），不重写下载和校验：

```ts
releaseUpdater({
  mirrorchyan?(installation): MirrorResource | undefined                   // { rid, platform? }，可异步
  github?(installation): GithubResource | undefined                        // { repository, asset(name, names) }，可异步
  defaultSource?: UpdateSource
  compareVersions?(remote, current): number                                // 默认按 Mirror酱 的语义化规则
  preserve?: readonly string[]                                             // 更新时不删除、不覆盖的相对路径
  requires?: readonly string[]                                             // 完整包必须包含的相对路径，缺少时拒绝安装
  accepts?(installation, content, type): Promise<void>                     // 替换任何文件前检查解压内容，抛错即拒绝，如前端与已装的不同
  install?(installation, artifact, context): Promise<void>                 // 替代默认的解压覆盖
  afterUpdate?(installation, context): Promise<void>                       // 程序已最新时也会运行，如 MaaCore 资源更新
})
```

- `install` 收到 `context.installArchive(file, type)`（默认方式：解压后整体替换或增量打补丁，带回滚，遵守 `preserve`）和 `context.extract(file)`（只解压到工作目录，供只替换个别文件的提供者使用，如 maa-cli）。
- 安装包按文件内容识别格式，支持 `.zip`、`.tar.gz` 和 `.7z`。`.7z` 只在 Windows 上可用，由系统自带的 `tar.exe` 解压；系统版本过旧、不支持 7z 时报错并保留旧版本。
- 同一来源可能发布多种布局的安装包（如完整程序与启动器）。提供者应填写 `requires`，写明本专项启动所需的文件，避免把装不上的布局覆盖到用户的安装上。
- 同一程序同时发布多种前端或版本的，更新沿用已安装的那一种，不改成另一种：`asset(name, names)` 按发行版的全部资产名选包，`accepts` 核对包内容，都对不上时抛错说明原因。全新安装时每种在 `catalog` 里各列一项，由用户选择。
- 更新前需要确认程序已关闭的提供者，在 `install` 里先检查，再调用 `context.installArchive`。
- 把更新交给脚本程序自己完成的专项使用 `program` 来源：`check` 尽量查询版本，`update` 启动程序的更新并等它结束。程序需要 CDK 时由专项写入，见 §2.8。
- `CatalogEntry = { id, label, description?, mirrorchyan?: MirrorResource, github?: GithubResource, setup?: { note, program? } }`。`setup` 表示有一步要由用户在图形界面里完成，见 §2.5。只有 `pathKind: 'directory'` 的提供者可以声明 catalog。
- Mirror酱插件在请求时处理 `MirrorResource.platform`。省略该字段时，自动按运行 MASuzuran 的主机填写系统和架构。显式对象只发送列出的字段，`platform: {}` 不传平台，`platform: { os: 'windows' }` 只传系统。MaaFramework 项目声明 `mirrorchyan_multiplatform: false` 时使用空对象。
- 根据[上游选包规则](https://github.com/MirrorChyan/docs/blob/main/2.%20自研客户端集成指南.md)，全新安装和更新要分别核对上传参数。同一资源的不同参数可能对应不同文件，查不到时不自动删减参数重试。
- 更新模块不得保存 CDK、另设 CDK 字段，或在日志和错误里输出 CDK 和带 CDK 的下载地址。自己实现的下载须校验 SHA-256，不降级，失败时保留旧版本。

### 2.3 更新流程

宿主先用 `inspect` 读当前版本，再调用 `updater.check` 或 `updater.update`，成功后重新 `inspect` 并保存版本；失败时 `lastCheck.error` 记录原因，工作目录总会被删除。更新源为 `none` 时不调用。以下是 `releaseUpdater()` 的行为：

1. 计划：按 `update.source` 查询。Mirror酱 每返回一次下载地址就计一次下载，所以查询分成三种：
   - 探测（检查更新、安装前预览）：`cdk` 参数为空，只取版本、更新日志和通道，不计次。
   - CDK 验证：带 CDK，`current_version` 填探测到的最新版本。服务端认为已是最新，不返回地址，只回答 CDK 状态和到期时间。结果按 CDK 摘要和资源缓存 6 小时。
   - 下载（更新、安装）：探测确认有新版本后，带 CDK 和本地版本请求一次，拿到地址立即下载。
   `cdk` 参数始终存在，`user_agent=AutoMascWebui`，探测、验证和下载使用相同的平台参数。本地版本高于所选通道的最新版本时不降级。Mirror酱 没有下载地址（未填 CDK、CDK 失效、资源不可下载）且有 GitHub 源时改用 GitHub，否则返回原因。GitHub 只使用带 SHA-256 摘要的发行资产。
   Mirror酱 错误码 8001 显示为「当前平台或通道暂无可用更新」，7001–7005 记为 CDK 问题。
2. 下载：下载到 `plugin-data/environment/updates/<uuid>`，校验大小，有 SHA-256 时校验摘要。GitHub 下载只接受 GitHub 的下载主机，日志和错误中不出现 CDK 或完整下载地址。
3. 安装：增量包失败时自动改用完整包。之后运行 `afterUpdate`。
4. 失败：抛错，旧版本保持安装。

互斥：更新期间宿主占用 `installation:<id>` 和 `path:<安装根目录>` 两个资源键。运行同一程序的托管也会登记这两个键，所以手动更新和运行不会同时进行。正在更新的程序不能删除；有任何任务正在运行或占用资源时，也不能删除脚本程序。

### 2.4 运行前更新

启动前先检查更新，有更新就先更新，再进入调度生命周期。`update.beforeRun` 登记时默认为真，用户可以逐个程序关闭。为真时，准备阶段最先执行「更新脚本程序」阶段（`installation`，30 分钟超时），在重试循环之外，一次运行只做一次。更新失败只记警告并沿用当前版本，取消则中止运行。

宿主不做定时检查或定时安装。

### 2.5 全新安装

页面动作 `installations.install` 接收 `entry`（`<kind>:<catalogId>`）、空目录或尚不存在的目录、名称和更新设置：

1. 先生成程序 ID，再按该 ID 密封单独填写的 CDK。非空目录、已登记的目录和正在安装其他程序的目录直接拒绝，原因显示在表单上。
2. 后台调用 `updater.install`。`releaseUpdater()` 按下载意图取完整包（Mirror酱 只给增量包时再请求一次完整包），解压后逐项复制进目录，不覆盖已有文件，然后运行 `afterUpdate`。
3. `inspect` 必须识别成功，然后登记程序。版本取 `inspect` 的结果，识别不到时用安装包版本。
4. 失败时删除本次创建的目录，原因留在 `installations.pending` 中，直到用户关闭。

脚本程序的安装独立于 MASuzuran：安装目录由用户选择，不能在 MASuzuran 的数据目录内；装好的程序不依赖 MASuzuran，删除登记也不删除文件。MASuzuran 最终只需要一个安装路径。

没有更新模块的程序（启动时自行更新）也可以安装：提供者用 `install: releaseInstaller({ requires?, preserve? })` 声明，登记后更新源为「不更新」。

安装包不便由 MASuzuran 完成的，catalog 条目声明 `setup`，由用户在图形界面里操作（只支持 Windows，非 Windows 上提供者不应列出该条目）：

| 声明 | 流程 |
| --- | --- |
| `setup: { note }` | 发行资产本身是安装程序（`.exe` / `.msi`）。表单不要求安装目录。MASuzuran 下载、校验后打开它，安装目录由用户在安装程序里选，之后用户在 MASuzuran 填写该目录。 |
| `setup: { note, program }` | 发行资产是压缩包，但首次启动要在程序自己的界面里完成安装。MASuzuran 照常解压到用户选的目录，再打开其中的 `program`。安装目录已知，程序关闭后自动识别并登记。 |

- `note` 写明用户要在窗口里做什么，显示在安装列表里。
- 程序在运行 MASuzuran 的电脑桌面上打开，需要管理员权限时由 Windows 询问。MASuzuran 不代替用户点击，也不使用静默参数。
- 打开后该项在 `installations.pending` 中标为等待用户（`waiting`），可以重新打开、完成登记或取消。`installations.finish` 接收安装目录，`inspect` 识别成功才登记；识别失败时说明原因并继续等待。
- 取消只删除下载的安装程序，不删除已经装好的文件。
- 等待状态不跨 MASuzuran 重启保存。重启后在「登记已安装的程序」中填写安装目录。

`installations.preview` 用探测查询某个 catalog 资源的版本和更新日志，不计次。`installations.verify-cdk` 用第一个可用的 Mirror酱 资源验证全局 CDK。

### 2.6 专项声明

```ts
type AdapterSpec = {
  installation?: { kinds: readonly string[]; required?: boolean }
  prepare?(input, previous, context?: { installation?: InstallationSnapshot }): Promise<Input>
}
```

- 声明了 `installation` 的专项，托管表单的「脚本程序」分组会出现 `installationId` 下拉框，只列出 `kinds` 内已启用的程序。
- `prepare` 通过第三个参数拿到所选程序，不得再把程序路径写进 `adapterConfig`。
- 运行、校验和归档读取 `script.installation`。选项源读取 `context.installation`，它来自表单里的 `installationId`，或已保存托管的程序。`profileOption` 的 `sourceBy` 可以是 `installationId`。
- `required` 为真时，没有选择程序的托管拒绝运行，提示「请在托管配置中选择脚本程序」。所选程序被删除或停用时提示「关联的脚本程序不可用」，并作为配置问题显示在调度中心。
- 原生配置解析器的第三个参数是所选程序，备份归档时一并传入。

### 2.7 页面

模拟器、游戏和脚本程序合在一个页面「工作区 → 运行环境」（`/environment`，视图 `builtin:environment`），用标签 `?tab=emulators|games|installations` 切换。子页：

| 路径 | 用途 |
| --- | --- |
| `/environment/emulators/new`、`/environment/emulators/:id/edit` | 模拟器配置 |
| `/environment/games/new`、`/environment/games/:id/edit` | 游戏配置 |
| `/environment/installations/new`、`/environment/installations/:id/edit` | 登记、编辑脚本程序 |
| `/environment/installations/install` | 从 Mirror酱 / GitHub 全新安装 |
| `/environment/installations/finish/:id` | 图形安装完成后填写安装目录 |

子页的 `parent` 都是 `/environment`，保存后回到对应标签。「脚本程序」标签列出全部程序：版本、更新源与通道、是否运行前更新、最近检查结果、更新日志对话框、CDK 状态提示，以及登记、安装、编辑、启停、检查更新、更新、提供者操作、按类型自动发现和删除。删除时会解除托管上的关联。安装和更新在后台进行，页面轮询显示进度。顶部的 Mirror酱 卡片显示全局 CDK 状态与到期时间，提供「验证 CDK」「设置 CDK」「获取 CDK」。

模拟器和游戏行显示版本，但不由宿主更新：
- 模拟器读取管理程序的 Windows 版本资源，驱动可用 `EmulatorDriver.versionFile(command)` 指向其它文件（雷电 `dnplayer.exe`，MuMu 同目录播放器）。
- 桌面游戏先读游戏旁 `config.ini` 的 `game_version`（Starward 读安装目录），否则读可执行文件的版本资源。
- 安卓游戏在运行准备阶段用 `dumpsys package` 读 `versionName` 并保存；填写了 ADB 地址的也可以在行内「读取版本」。
- 云游戏不读版本。

版本资源由 `fileVersion(path)` 解析（SDK `@auto-mas/plugin-sdk/server/environment` 导出），优先 `ProductVersion`，否则取固定文件版本，结果按修改时间缓存。

### 2.8 把 CDK 交给脚本程序

有的脚本程序自己更新并需要 Mirror酱 CDK。专项用以下方法取得，规则相同：程序单独填写的优先，未填时用全局 CDK，都没有时为 `undefined`。

| 场合 | 方法 |
| --- | --- |
| 更新模块内 | `context.cdk()` |
| 专项运行时 | `options.credentials.cdk()`，取出的值在本次运行的输出里打码 |
| 其他注入了 `mas.environment` 的代码 | `environment.installations.cdk(installationId?)` |

CDK 只能写进脚本程序自己的配置，写入方式遵守[配置隔离契约](isolation.md)，并声明 `credential.handoff`（见[凭据契约](credentials.md) §2.4）。不得写进日志、MASuzuran 的配置或其他位置。

只在脚本由 MASuzuran 运行时确实会读取 CDK 的情况下才写入。各脚本按源码核对的结果（2026-12-27）：

| 脚本 | CDK 的位置 | 处理 |
| --- | --- | --- |
| 三月七 | `config.yaml` 的 `mirrorchyan_cdk`，明文 | 更新源为 Mirror酱时写入，运行后还原 |
| MAA | `config/gui.json`、`gui.new.json`，按当前 Windows 用户加密（DPAPI） | 不写：运行时已关闭 MAA 自身的更新，更新由宿主完成 |
| BetterGI | Windows 凭据管理器，不在配置文件里 | 不写：只有它的更新窗口使用，更新由宿主完成 |
| SRA | `%APPDATA%\SRA` 的设置，加密 | 不写：只有图形界面更新时使用，更新由宿主完成 |
| BAAH | `DATA/CONFIGS/software_config.json` 的 `SEC_KEY_M`，由 BAAH 自己加密 | 不写：只有它的更新程序使用，更新由宿主完成 |
| OK-WW、OK-NTE、MaaEnd | 未核实 | 不写：更新由宿主完成 |

## 3. 已接入的提供者

| kind | 插件 | 路径 | 更新 |
| --- | --- | --- | --- |
| `executable` | 宿主 | 可执行文件 | 不更新 |
| `maafw-project` | maafw-projects | 含 `interface.json` 的项目目录 | Mirror酱（`mirrorchyan_rid`，按 `mirrorchyan_multiplatform` 决定平台参数）、GitHub（`interface.json` 的 `github`）；同时发布多种前端（MFAA、MXU、PiCLI、MFW）的项目沿用已装的前端，见表后说明；保留 `config`、`debug`、`cache`；操作：准备 Python / Node Agent；可安装 M9A（MFAA 或 MXU）、MSS |
| `baah` | baah | BAAH 目录 | Mirror酱 `BAAH`（全新安装按平台取得完整包，更新不传平台，取 `_update.zip`）、GitHub `BlueArchiveArisHelper/BAAH`；自定义安装，先确认 BAAH 未运行；可安装 BAAH（完整包不含配置，需先在 BAAH 中建立配置） |
| `maaend` | maaend | MaaEnd 目录 | Mirror酱（按平台）、GitHub；先确认 MaaEnd 未运行；可安装 MaaEnd |
| `maa-gui` | maa | 含 `MAA.exe` 的目录 | 版本读自 `MAA.exe`；Mirror酱 `MAA`（按平台）或 GitHub `MAA-*-win-x64.zip`，建议关闭 MAA 自身的自动更新；选「不更新」则完全交给 MAA；保留 `config`、`debug`、`cache`；可安装 |
| `maa-cli` | maa | maa-cli 可执行文件 | GitHub `MaaAssistantArknights/maa-cli`，只替换该文件；`afterUpdate` 运行 `maa update --batch`。取代已删除的 `maa-updates` 插件 |
| `okww` | okww | 含 `ok-ww.exe` 的打包版目录，或含 `main.py` 的源码目录 | 打包版：版本读自启动器的 `app.json`；GitHub `ok-oldking/ok-wuthering-waves` 完整包，按启动器当前配置选国内或国际版，国内版另有 Mirror酱 `okww`（不传平台，带平台的是安装器）；先确认 OK-WW 未运行；保留 `configs`、`logs`、`screenshots`；可安装国内版、国际版。源码版不更新 |
| `oknte` | oknte | 含 `ok-nte.exe` 和 `_internal` 的目录 | 版本读自 `pyappify-files.json`；仅接受根目录含 `_internal` 的独立本体。Mirror酱 `ok-nte-zip` 通用包仍校验布局，Windows x64 的启动器版不适用。GitHub `BnanZ0/ok-nte` 只选 `-body.zip`；保留 `configs`、`logs`、`screenshots` |
| `bettergi` | bettergi | 含 `BetterGI.exe` 的目录 | 版本读自主程序；Mirror酱 `BGI`（按平台取程序包，不带平台的是安装器）或 GitHub `babalae/better-genshin-impact`（`.7z`）；保留 `User`、`log`、`Cache`、`Repos`、`WebView2Data`；可安装 |
| `m7a` | hsr | 含 `m7a.exe` 的目录；没有该文件的旧版认 `March7th Assistant.exe`，可登记和更新，更新后才能运行 | 版本读自 `assets/config/version.txt`；Mirror酱 `March7thAssistant`（不传平台）或 GitHub `moesnow/March7thAssistant` 完整包；先确认三月七未运行；保留 `config.yaml`、`settings`、`logs`、`temp`、`userdata` 和 `3rdparty` 中模拟宇宙、锄大地的用户设置；可安装 |
| `sra` | hsr | 含 `SRA-cli.exe` 的目录 | 版本读自 `SRACore/util/const.py`；Mirror酱 `StarRailAssistant`（不传平台）或 GitHub `Shasnow/StarRailAssistant` 完整包；先确认 SRA 未运行；保留 `log`，用户配置在 `%APPDATA%\SRA`，不受更新影响；自行安装的扩展更新后需重新安装；可安装 |
| `whimbox` | whimbox | 奇想盒安装目录 | 自定义更新：GitHub `nikkigallery/Whimbox` 的 wheel，校验 SHA-256 后用程序自带的 Python 安装。安装前在程序目录内备份整个 `python-embedded`，失败时换回，中断后在下次更新时换回；更新期间需要同等大小的空闲空间。可安装：打开官方安装程序 `whimbox_app-setup-*.exe`，由用户完成安装和首次初始化 |
| `src` | src | 含 `src.exe` 的目录 | 不更新，SRC 启动时自行用 git 更新。可安装国内版、国际版：解压 GitHub 完整包（`.7z`），再打开 `src.exe` 由用户点击安装 |
| `zenless` | zenless | 含 OneDragon 启动器的目录 | 不更新，一条龙启动器启动时自行更新代码。可安装：GitHub 集成启动器完整包 `*-WithRuntime-Full.zip` |

MaaFramework 项目的前端按安装目录识别（2026-12-28 核对 M9A、MRA、MaaTOT、MaaPVZ、MSS、MaaEnd、SnowBreak 等发布包）：

| 前端 | 目录特征 | 资产名 |
| --- | --- | --- |
| MFAA | `MFAAvalonia.dll` | 含 `MFAA` 或 `mfa` |
| MFW | `MFW.exe` 或 `CFA_setting.json` | 含 `MFW` |
| MXU | 有 `maafw/`，没有以上文件 | 含 `MXU` |
| PiCLI | 根目录有 MaaFramework 运行库，没有以上文件 | 含 `PiCLI` |

`interface.json` 的 `mirrorchyan_rid` 以 `-MXU` 结尾时按 MXU 处理（M9A、MRA 为两种前端分别设了 Mirror酱 资源）。有的项目两种前端共用一个 `mirrorchyan_rid`（如 MaaPVZ），下载后发现前端不同就拒绝安装，提示改用 GitHub。

双引擎托管（崩铁）的主程序用 `installationId`，第二个程序用专项自己的下拉框选择，值是脚本程序 ID。运行前更新只作用于主程序，第二个程序需要手动更新或由另一个以它为主程序的托管更新。

## 4. 将来 / 待定

- 双引擎托管的第二个程序在运行前不自动更新，也不受 `installation:<id>` 互斥键保护，只登记目录键。
- 原版 AUTO-MAS 迁移暂不创建脚本程序，程序路径不随托管导入，迁移后需要在「运行环境 → 脚本程序」登记并在托管中重新选择。
- 模拟器和游戏只读取版本，不由宿主更新。
- 文件型提供者（maa-cli）不能从零安装，只能登记已有的程序。

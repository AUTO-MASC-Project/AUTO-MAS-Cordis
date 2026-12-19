# C8 脚本程序契约

> 状态：已实现（Runtime 0.11.8、SDK 0.1.8）。
> 实现：`server/environment/installations.ts`、`server/environment/installation-pages.ts`、`server/mirrorchyan.ts`。

## 0. 一句话

用户装好的脚本程序（MAA、BAAH、MaaFramework 项目、MaaEnd 等）由「运行环境」插件统一登记一次，多个托管引用同一份。版本检查、Mirror酱 / GitHub 更新和运行前更新由宿主完成，专项只描述「怎样识别、从哪里更新、怎样安装」。

## 1. 解决的问题

- 程序路径散落在各专项的托管字段里（`command`、`projectPath`、`guiCommand`、BAAH 目录……），同一份安装在多个托管里各填一次。
- 每个专项各写一套更新：MaaFramework 项目的托管副本和 Mirror酱客户端、BAAH 的更新器、独立的 `maa-updates` 插件。CDK 存放、下载校验、回滚和资源互斥各不相同。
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
    source: 'none' | 'mirrorchyan' | 'github'
    channel: 'stable' | 'beta' | 'alpha'   // 稳定版；公测版 = 稳定版与公测版中较新者；内测版 = 三者中最新者
    cdk?: SealedField
    beforeRun: boolean
    auto?: 'off' | 'check' | 'install'      // 每日自动：只检查，或在执行器空闲时安装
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
  mirrorchyan?(installation): MirrorResource | undefined                   // { rid, os?, arch? }
  github?(installation): GithubResource | undefined                        // { repository, asset(name) }
  compareVersions?(remote, current): number                                // 默认按 Mirror酱 的语义化规则
  defaultSource?: UpdateSource                                             // 登记时的默认更新源，如 MAA 图形版为 'none'
  catalog?: readonly CatalogEntry[]                                        // 可从零安装的资源
  preserve?: readonly string[]                                             // 更新时不删除、不覆盖的相对路径
  install?(installation, artifact, context): Promise<void>                 // 替代默认的解压覆盖
  afterUpdate?(installation, context): Promise<void>                       // 程序已最新时也会运行，如 MaaCore 资源更新
  discover?(signal): Promise<{ name: string; path: string }[]>
  actions?: readonly InstallationAction[]                                  // 行内的额外操作，如准备 Agent 环境
}
```

- `install` 收到 `context.installArchive(file, type)`（默认方式：解压后整体替换或增量打补丁，带回滚，遵守 `preserve`）和 `context.extract(file)`（只解压到工作目录，供只替换个别文件的提供者使用，如 maa-cli）。
- 没有 `mirrorchyan` 和 `github` 的提供者只登记路径，页面上不显示更新设置。
- `CatalogEntry = { id, label, description?, mirrorchyan?: MirrorResource, github?: GithubResource }`。资源按平台拆分时 `mirrorchyan.platform` 填 `hostMirrorPlatform()`；MaaFramework 项目以 `interface.json` 的 `mirrorchyan_multiplatform` 为准，值为 `false` 时不带平台参数。只有 `pathKind: 'directory'` 的提供者可以声明 catalog。
- 提供者不得自己保存 CDK、拼接下载地址或写日志输出完整 URL。

### 2.3 更新流程

1. 计划：按 `update.source` 查询。Mirror酱 每返回一次下载地址就计一次下载，所以宿主把查询分成三种：
   - 探测（检查更新、每日检查、安装前预览）：`cdk` 参数为空，只取版本、更新日志和通道，不计次。
   - CDK 验证：带 CDK，`current_version` 填探测到的最新版本。服务端认为已是最新，不返回地址，只回答 CDK 状态和到期时间。结果按 CDK 摘要和资源缓存 6 小时。
   - 下载（更新、安装）：探测确认有新版本后，带 CDK 和本地版本请求一次，拿到地址立即下载。
   `cdk` 参数始终存在，`user_agent=AutoMascWebui`，只有资源按平台拆分时才带 `os` / `arch`。本地版本高于所选通道的最新版本时不降级。Mirror酱 没有下载地址（未填 CDK、CDK 失效、资源不可下载）且提供者有 GitHub 源时改用 GitHub，否则返回原因。GitHub 只使用带 SHA-256 摘要的发行资产。
   Mirror酱 错误码 8001 显示为「当前平台或通道暂无可用更新」，7001–7005 记为 CDK 问题。
2. 下载：下载到 `plugin-data/environment/updates/<uuid>`，校验大小，有 SHA-256 时校验摘要。GitHub 下载只接受 GitHub 的下载主机，日志和错误中不出现 CDK 或完整下载地址。
3. 安装：增量包失败时自动改用完整包。之后运行 `afterUpdate`，重新 `inspect` 记录版本。
4. 失败：旧版本保持安装，`lastCheck.error` 记录原因。工作目录总会被删除。

互斥：更新期间宿主占用 `installation:<id>` 和 `path:<安装根目录>` 两个资源键。运行同一程序的托管也会登记这两个键，所以手动更新和运行不会同时进行。删除正在更新或仍有运行的程序会被拒绝。

### 2.4 运行前更新与每日自动

`update.beforeRun` 为真时，准备阶段最先执行「更新脚本程序」阶段（`installation`，30 分钟超时），在重试循环之外，一次运行只做一次。更新失败只记警告并沿用当前版本，取消则中止运行。

`update.auto` 不为 `off` 时，宿主每小时查看一次：距上次成功检查超过 24 小时的程序做一次探测。`install` 在发现新版本且执行器空闲（没有运行中的任务和资源占用）时开始更新；忙时留到之后空闲的整点，不再重复检查。

### 2.5 全新安装

页面动作 `installations.install` 接收 `entry`（`<kind>:<catalogId>`）、空目录或尚不存在的目录、名称和更新设置：

1. 拒绝非空目录和已登记的目录，先生成程序 ID，再按该 ID 密封单独填写的 CDK。
2. 后台按下载意图取完整包（Mirror酱 只给增量包时再请求一次完整包），解压后逐项复制进目录，不覆盖已有文件。
3. 运行 `afterUpdate`，`inspect` 必须识别成功，然后登记程序。版本取 `inspect` 的结果，识别不到时用安装包版本。
4. 失败时删除本次创建的目录，原因留在 `installations.pending` 中，直到用户关闭。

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

子页的 `parent` 都是 `/environment`，保存后回到对应标签。「脚本程序」标签列出全部程序：版本、更新源与通道、每日自动、最近检查结果、更新日志对话框、CDK 状态提示，以及登记、安装、编辑、启停、检查更新、更新、提供者操作、按类型自动发现和删除。删除时会解除托管上的关联。安装和更新在后台进行，页面轮询显示进度。顶部的 Mirror酱 卡片显示全局 CDK 状态与到期时间，提供「验证 CDK」「设置 CDK」「获取 CDK」。

模拟器和游戏行显示版本，但不由宿主更新：
- 模拟器读取管理程序的 Windows 版本资源，驱动可用 `EmulatorDriver.versionFile(command)` 指向其它文件（雷电 `dnplayer.exe`，MuMu 同目录播放器）。
- 桌面游戏先读游戏旁 `config.ini` 的 `game_version`（Starward 读安装目录），否则读可执行文件的版本资源。
- 安卓游戏在运行准备阶段用 `dumpsys package` 读 `versionName` 并保存；填写了 ADB 地址的也可以在行内「读取版本」。
- 云游戏不读版本。

版本资源由 `fileVersion(path)` 解析（SDK `@auto-mas/plugin-sdk/server/environment` 导出），优先 `ProductVersion`，否则取固定文件版本，结果按修改时间缓存。

## 3. 已接入的提供者

| kind | 插件 | 路径 | 更新 |
| --- | --- | --- | --- |
| `executable` | 宿主 | 可执行文件 | 不更新 |
| `maafw-project` | maafw-projects | 含 `interface.json` 的项目目录 | Mirror酱（`mirrorchyan_rid`，按 `mirrorchyan_multiplatform` 决定平台参数）、GitHub（`interface.json` 的 `github`）；保留 `config`、`debug`、`cache`；操作：准备 Python / Node Agent；可安装 M9A |
| `baah` | baah | BAAH 目录 | Mirror酱 `BAAH`（不分平台）、GitHub `BlueArchiveArisHelper/BAAH`；自定义安装，先确认 BAAH 未运行；可安装 BAAH（完整包不含配置，需先在 BAAH 中建立配置） |
| `maaend` | maaend | MaaEnd 目录 | Mirror酱（按平台）、GitHub；先确认 MaaEnd 未运行；可安装 MaaEnd |
| `maa-gui` | maa | 含 `MAA.exe` 的目录 | 版本读自 `MAA.exe`；默认不由宿主更新（MAA 自带更新），可改为 Mirror酱 `MAA`（按平台）或 GitHub `MAA-*-win-x64.zip`，此时应关闭 MAA 自身的自动更新；保留 `config`、`debug`、`cache`；可安装 |
| `maa-cli` | maa | maa-cli 可执行文件 | GitHub `MaaAssistantArknights/maa-cli`，只替换该文件；`afterUpdate` 运行 `maa update --batch`。取代已删除的 `maa-updates` 插件 |

## 4. 将来 / 待定

- okww、oknte、src、whimbox、bettergi、hsr、zenless 仍用各自的 `command` 字段，待逐个注册提供者。
- 原版 AUTO-MAS 迁移暂不创建脚本程序，迁移后需要在「运行环境 → 脚本程序」登记并在托管中重新选择。
- MSS 在 Mirror酱 上对所有平台参数都返回 8001，暂未列入 catalog。
- 模拟器和游戏只读取版本，不由宿主更新。
